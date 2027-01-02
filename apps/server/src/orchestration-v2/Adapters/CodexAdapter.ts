import * as CodexSampleUsage from "../../usage/CodexSampleUsage.ts";
import {
  recordCodexSteers,
  type CodexSteerState,
  type CodexSteerUpdate,
} from "./CodexSteerReceipts.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import { brokenRuntimeError } from "../../provider/providerCompatibility.ts";
import {
  revertCodexThread,
  revertCodexThreadAfterTurn,
  revertCodexThreadFromKnownTurns,
} from "../../provider/CodexThreadRevert.ts";
import { historyResponseItems } from "@t3tools/provider-core/server/handoffBudget";
import { makeProviderTextDeltaCoalescer } from "./ProviderTextDeltaCoalescer.ts";
import {
  canSuggestPrompt,
  offerablePromptSuggestion,
  promptSuggestionSource,
  promptSuggestionInstruction,
} from "@t3tools/provider-core/server/promptSuggestion";
import {
  mcpToolPresentation,
  type McpToolPresentation,
} from "../../provider/CodexToolPresentation.ts";
import {
  makeCodexTurnTokenUsageState,
  getCodexTurnAccumulator,
  accumulateCodexTurnTokenUsage,
  completeCodexTurnTokenUsage,
  type CodexTurnTokenUsageState,
} from "../../provider/CodexTurnTokenUsage.ts";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import type { CodexEffectiveRuntime } from "../../provider/CodexManagedRuntime.ts";
import { classifyCodexManagedError } from "../../provider/CodexManagedErrors.ts";
import {
  buildCodexInitializeParams,
  codexAppServerEnvironment,
  codexDefaultReasoningEffortOverride,
  makeCodexPluginSkillsReady,
  resolveCodexAppServerArgs,
} from "../../provider/CodexProvider.ts";
import {
  codexRateLimitsToUpdate,
  mergeCodexRateLimits,
  codexMessageResetAt,
  codexTimeZone,
  codexUsageLimitResetAt,
  activeCodexUsageLimit,
  type CodexRateLimitSnapshot,
} from "../../provider/codexUsageLimits.ts";
import { mcpServerVariableRecord, type ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import {
  ThreadId,
  type TurnItemId,
  type ProviderThreadId,
  type ProviderTurnId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isOrchestrationV2WorkActive,
  TOOL_STOPPED_AWAITING_APPROVAL,
  OrchestrationV2ProviderGoal,
  parseGoalCommand,
  isDelegatedAppThread,
  type OrchestrationV2GoalCommand,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2PlanStep,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderMcpSignInError } from "@t3tools/contracts/provider";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderUserInputAnswers,
  ProviderApprovalDecision,
  ProviderApprovalOption,
  ProviderApprovalPushHooks,
  ProviderRequestKind,
  RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type {
  ServerProviderAuth,
  ServerProviderCompatibilityAdvisory,
  ServerProviderModel,
} from "@t3tools/contracts/server";
import {
  type AgentFeedbackMode,
  type CodexMcpToolApproval,
  codexMcpToolApprovalKey,
  CodexSettings,
} from "@t3tools/contracts/settings";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { userTextOfExpandedCitations } from "@t3tools/shared/assistantCitations";
import { matchSkillMentions, SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { trackAgentProcess, AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  COMPUTER_USE_TOOL_SOURCE,
  dynamicToolSurface,
  dynamicToolTitle,
} from "@t3tools/shared/toolActivity";
import { getModelSelectionStringOptionValue, modelSelectionsEqual } from "@t3tools/shared/model";
import {
  appendGeneratedImageEmbeds,
  generatedMediaEmbed,
} from "@t3tools/shared/generatedImageMarkdown";
import { parseSemver } from "@t3tools/shared/semver";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { mcpToolResultOutput } from "@t3tools/shared/toolOutput";
import { terminalOutputPlainText } from "@t3tools/shared/terminalOutput";
import { oauthCallbackUrl } from "@t3tools/shared/oauthCallback";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexErrors from "effect-codex-app-server/errors";
import * as CodexSchema from "effect-codex-app-server/schema";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  attachmentFileExtension,
  resolveAttachmentPath,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as WindowsProcessEnvironment from "../../process/windowsProcessEnvironment.ts";
import { getCodexServiceTierOptionValue } from "../../codexModelOptions.ts";
import { ServerConfig } from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { parseElicitationForm } from "@t3tools/provider-acp/server/elicitationForm";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  codexSoundDeliveryFailure,
  codexSoundResult,
  codexSoundText,
  isCodexSoundTool,
  saveCodexSound,
  type CodexSoundClip,
} from "../../provider/CodexSound.ts";
import {
  codexAudioExtensions,
  codexDecodedAudioBudget,
  codexDecodedAudioBytes,
  isCodexAudio,
} from "../../provider/CodexAudio.ts";
import { buildCodexAdditionalContext } from "../../provider/CodexDeveloperInstructions.ts";
import {
  describeMcpElicitation,
  persistableCodexMcpTool,
  toMcpElicitationResponse,
} from "../../provider/CodexMcpElicitation.ts";
import {
  codexHomeLaunchArgs,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
  withCodexSqliteHome,
} from "../../provider/Drivers/CodexHomeLayout.ts";
import {
  boundProviderEventForLogging,
  shouldPersistProviderEvent,
} from "../../provider/EventNdjsonLogger.ts";
import { LISTENER_OWNER_ENV, listenerOwner } from "@t3tools/provider-core/server/listenerOwner";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { resolveCodexLaunchArgs } from "../../provider/codexLaunchArgs.ts";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  MCP_APP_EXTENSION_ID,
  MCP_APP_MIME_TYPE,
  MCP_APP_OUTPUT_KEY,
  MCP_APP_RESOURCE_SCHEME,
} from "@t3tools/shared/mcpApp";
import { snapshotMcpApp } from "../../mcpApps/McpAppSnapshot.ts";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { backgroundWorkNotification } from "@t3tools/provider-core/server/notification";
import {
  makeProviderFailure,
  makeProviderFailureTurnItem,
  makeProviderRetryTurnItem,
  PROVIDER_RETRY_BUDGET_MS,
} from "@t3tools/provider-core/server/failure";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@t3tools/provider-core/server/attachmentPrompt";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { buildWorkspaceInstructions } from "@t3tools/provider-core/server/runtimeInstructions";

import {
  CODEX_DRIVER_KIND,
  CodexAppServerClientFactory,
  codexViewedIdlePolicy,
  CodexProviderCapabilities,
  type CodexAppServerClientFactoryShape,
  type CodexAppServerClientOpenInput,
  enabledSkillNames,
} from "./CodexAdapterSupport.ts";

const CODEX_PROVIDER = CODEX_DRIVER_KIND;

const CODEX_CAPACITY_MAX_RETRIES = 5;
const CODEX_LATE_INTERRUPT_MAX_RETRIES = 2;
// How long Stop waits for Codex to end the turn before the user is offered Force stop.
const CODEX_STOP_CONFIRM_TIMEOUT_MS = 10_000;

type CodexFileChangeKinds = Readonly<Record<string, CodexSchema.V2PatchChangeKind>>;

// Codex cannot edit a goal; setting "edit <text>" would replace the current one.
function parseCodexGoalCommand(
  message: Parameters<typeof parseGoalCommand>[0],
): OrchestrationV2GoalCommand | null {
  const command = parseGoalCommand(message);
  return command?.type === "set" && /^edit\s/iu.test(command.objective)
    ? { type: "show" }
    : command;
}

// Always quoted, so whitespace in a path stays inside its token.
function quotedPatchPath(path: string): string {
  const quoted = quoteGitPatchPath(path);
  return quoted.startsWith('"') ? quoted : `"${quoted}"`;
}

// Diff parsers split at Git headers once one exists, so each file of a multi-file patch needs its own.
function codexFileChangePatch(changes: ReadonlyArray<CodexSchema.V2FileUpdateChange>): string {
  return changes
    .map(({ path, kind, diff }) => {
      const oldPath = path;
      const newPath = (kind.type === "update" && kind.move_path) || path;
      // Without Git's rename headers, Pierre shows a move as an edit of the new path.
      const rename =
        newPath === oldPath
          ? ""
          : `similarity index ${/^@@/m.test(diff) ? 0 : 100}%\nrename from ${quoteGitPatchPath(oldPath)}\nrename to ${quoteGitPatchPath(newPath)}\n`;
      const git = `diff --git ${quotedPatchPath(`a/${oldPath}`)} ${quotedPatchPath(`b/${newPath}`)}\n${rename}`;
      if (kind.type === "update" && diff.startsWith("diff --git ")) return diff;
      if (kind.type === "update" && diff.startsWith("--- ")) return `${git}${diff}`;
      let hunks = diff;
      // Codex records added and deleted files as their raw contents; Git gives an empty one no hunk.
      if (kind.type !== "update" && diff.length > 0) {
        const lines = diff.split("\n");
        const hasFinalNewline = diff.endsWith("\n");
        if (hasFinalNewline) lines.pop();
        const added = kind.type === "add";
        const range = `1,${lines.length}`;
        hunks = `@@ -${added ? "0,0" : range} +${added ? range : "0,0"} @@\n${lines.map((line) => `${added ? "+" : "-"}${line}`).join("\n")}\n${hasFinalNewline ? "" : "\\ No newline at end of file\n"}`;
      }
      const before = kind.type === "add" ? "/dev/null" : quotedPatchPath(`a/${oldPath}`);
      const after = kind.type === "delete" ? "/dev/null" : quotedPatchPath(`b/${newPath}`);
      const mode =
        kind.type === "update"
          ? ""
          : `${kind.type === "add" ? "new" : "deleted"} file mode 100644\n`;
      return `${git}${mode}--- ${before}\n+++ ${after}\n${hunks}`;
    })
    .map((section) => (section.endsWith("\n") ? section : `${section}\n`))
    .join("");
}

// The prompt states the operation being approved; Codex's `reason` goes to the item's `reason`.
function codexFileChangeApprovalPrompt(input: {
  readonly grantRoot?: string | null;
  readonly fileChanges?: CodexFileChangeKinds;
}): string | undefined {
  const entries = Object.entries(input.fileChanges ?? {}).toSorted(([left], [right]) =>
    left.localeCompare(right),
  );
  // The card scrolls, so every path is listed.
  const described = entries.map(([path, change]) => {
    const movePath = change.type === "update" ? change.move_path : undefined;
    return movePath ? `${change.type} ${path} -> ${movePath}` : `${change.type} ${path}`;
  });
  const grantRoot = input.grantRoot?.trim();
  return [...described, ...(grantRoot ? [`write ${grantRoot}`] : [])].join("\n") || undefined;
}

function codexCommandApprovalPrompt(
  input: Pick<
    CodexSchema.CommandExecutionRequestApprovalParams,
    "command" | "cwd" | "networkApprovalContext"
  >,
): string | undefined {
  const network = input.networkApprovalContext;
  return (
    [
      ...(input.command?.trim() ? [input.command] : []),
      ...(input.cwd?.trim() ? [`cwd ${input.cwd}`] : []),
      ...(network ? [`network ${network.protocol} ${network.host}`] : []),
    ].join("\n") || undefined
  );
}

function codexFileSystemPathLabel(path: CodexSchema.V2FileSystemPath): string {
  if (path.type === "path") return path.path;
  if (path.type === "glob_pattern") return path.pattern;
  const special = path.value;
  switch (special.kind) {
    case "root":
      return "/ (entire filesystem)";
    case "slash_tmp":
      return "/tmp";
    case "tmpdir":
      return "temporary directory";
    case "minimal":
      return "minimal system paths";
    case "project_roots":
      return ["project roots", special.subpath].filter(Boolean).join("/");
    case "unknown":
      return [special.path, special.subpath].filter(Boolean).join("/") || "unknown path";
  }
}

function codexPermissionsApprovalPrompt(
  permissions: CodexSchema.PermissionsRequestApprovalParams["permissions"],
): string | undefined {
  // Codex may list a path both in the legacy `read`/`write` lists and in `entries`.
  const lines = new Set<string>();
  for (const access of ["read", "write"] as const) {
    for (const path of permissions.fileSystem?.[access] ?? []) lines.add(`${access} ${path}`);
  }
  for (const entry of permissions.fileSystem?.entries ?? []) {
    lines.add(`${entry.access} ${codexFileSystemPathLabel(entry.path)}`);
  }
  if (permissions.network?.enabled) lines.add("network");
  return [...lines].join("\n") || undefined;
}

export function normalizeCodexThreadLoadModelSelection(selection: ModelSelection): ModelSelection {
  // Codex applies effort on turn/start; resume discards its pinned request effort.
  const { options, ...rest } = selection;
  const loadOptions = options?.filter((option) => option.id !== "reasoningEffort");
  return { ...rest, ...(loadOptions?.length ? { options: loadOptions } : {}) };
}

// Reasoning-effort changes preserve the tokenizer and context window; other changes need fresh telemetry.
function canReuseCodexContextUsage(previous: ModelSelection, next: ModelSelection): boolean {
  return modelSelectionsEqual(
    {
      ...previous,
      options: (previous.options ?? []).filter((option) => option.id !== "reasoningEffort"),
    },
    { ...next, options: (next.options ?? []).filter((option) => option.id !== "reasoningEffort") },
  );
}

export function codexProviderTurnTokenUsage(
  tokenUsage: CodexSchema.V2ThreadTokenUsageUpdatedNotification["tokenUsage"],
  updatedAt: string,
) {
  return {
    usedTokens: Math.max(0, tokenUsage.last.totalTokens),
    maxTokens: tokenUsage.modelContextWindow ?? null,
    inputTokens: Math.max(0, tokenUsage.last.inputTokens),
    cachedInputTokens: Math.max(0, tokenUsage.last.cachedInputTokens),
    outputTokens: Math.max(0, tokenUsage.last.outputTokens),
    reasoningOutputTokens: Math.max(0, tokenUsage.last.reasoningOutputTokens),
    updatedAt,
  };
}
const CODEX_ASSISTANT_DELTA_FLUSH_INTERVAL_MS = 50;
// Plan flushes store three copies; use the client's assistant-text cadence.
const CODEX_PLAN_DELTA_FLUSH_INTERVAL_MS = 400;
const CodexBackgroundTerminalTerminateResponse = Schema.Struct({
  terminated: Schema.Boolean,
});
const CodexBackgroundTerminalsListResponse = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      processId: Schema.String,
      itemId: Schema.optionalKey(Schema.String),
    }),
  ),
  nextCursor: Schema.NullOr(Schema.String),
});
type CodexBackgroundTerminalsListPage = typeof CodexBackgroundTerminalsListResponse.Type;
const decodeCodexBackgroundTerminalTerminateResponse = Schema.decodeUnknownEffect(
  CodexBackgroundTerminalTerminateResponse,
);
const decodeCodexBackgroundTerminalsListResponse = Schema.decodeUnknownEffect(
  CodexBackgroundTerminalsListResponse,
);
// Initialize normally answers in under a second; leave room for a slow first launch.
const CODEX_INITIALIZE_TIMEOUT = "30 seconds";
const CodexThreadSampleResponse = Schema.Struct({ text: Schema.NullOr(Schema.String) });
const decodeCodexThreadSampleResponse = Schema.decodeUnknownEffect(CodexThreadSampleResponse);
const CODEX_CLIENT_CAPABILITIES = {
  experimentalApi: true,
  optOutNotificationMethods: ["turn/diff/updated"],
  extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } },
} as const;

function toProtocolError(
  detail: string,
  payload?: unknown,
): ProviderAdapter.ProviderAdapterProtocolError {
  return new ProviderAdapter.ProviderAdapterProtocolError({
    driver: CODEX_PROVIDER,
    detail,
    ...(payload === undefined ? {} : { payload }),
  });
}

const CODEX_THREAD_IN_USE_MESSAGE =
  "This conversation is open in another Codex client, such as the Codex app, the Codex CLI, or an IDE extension. Codex lets one client write to a conversation at a time. Quit that client, then send your message again.";

const isCodexAppServerRequestError = Schema.is(CodexErrors.CodexAppServerRequestError);

// Codex holds a per-thread writer lock for as long as a thread stays loaded in
// any app-server sharing the same CODEX_HOME, and reports a conflict this way.
function isCodexActiveWriterError(error: unknown): boolean {
  return (
    isCodexAppServerRequestError(error) &&
    error.code === -32600 &&
    error.errorMessage.includes("already has an active writer")
  );
}

// Codex reports a method it does not have as an unknown variant, not as -32601. A setting value it
// does not know reads the same, so the message has to name the method.
function isCodexUnknownMethodError(error: unknown): boolean {
  return (
    isCodexAppServerRequestError(error) &&
    (error.code === -32601 ||
      (error.code === -32600 &&
        error.errorMessage.startsWith(`Invalid request: unknown variant \`${error.method}\``)))
  );
}

// How a Codex without goals answers a goal request: the feature is off, or the method is unknown.
function isCodexGoalsUnsupportedError(error: unknown): boolean {
  return (
    isCodexUnknownMethodError(error) ||
    (isCodexAppServerRequestError(error) &&
      error.code === -32600 &&
      error.errorMessage === "goals feature is disabled")
  );
}

function isCodexThreadNotFoundError(error: unknown): boolean {
  return (
    isCodexAppServerRequestError(error) &&
    error.code === -32600 &&
    error.errorMessage.startsWith("thread not found:")
  );
}

// Codex refuses a request this way before reading it, so whatever it asked for did not happen.
function isCodexOverloadedError(error: unknown): boolean {
  return isCodexAppServerRequestError(error) && error.code === -32001;
}

function codexTimestamp(seconds: number | null | undefined): DateTime.Utc {
  return seconds === null || seconds === undefined
    ? DateTime.nowUnsafe()
    : DateTime.makeUnsafe(seconds * 1000);
}

function codexUserMessageText(content: ReadonlyArray<CodexSchema.V2UserInput>): string {
  return content
    .flatMap((item) => (item.type === "text" ? [item.text] : []))
    .join("\n")
    .trim();
}

function mapCodexTurnStatus(
  status: CodexSchema.V2TurnStatus,
): OrchestrationV2ProviderTurn["status"] {
  switch (status) {
    case "completed":
      return "completed";
    case "interrupted":
      return "interrupted";
    case "failed":
      return "failed";
    case "inProgress":
      return "running";
  }
}

function providerTurnStatusToTerminal(
  status: OrchestrationV2ProviderTurn["status"],
): Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }>["status"] {
  switch (status) {
    case "completed":
      return "completed";
    case "interrupted":
      return "interrupted";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "pending":
    case "running":
      return "failed";
  }
}

function codexItemStatus(status: "inProgress" | "completed" | "failed" | "declined"): {
  readonly node: OrchestrationV2ExecutionNode["status"];
  readonly turnItem: OrchestrationV2TurnItem["status"];
  readonly completed: boolean;
} {
  switch (status) {
    case "inProgress":
      return { node: "running", turnItem: "running", completed: false };
    case "completed":
      return {
        node: "completed",
        turnItem: "completed",
        completed: true,
      };
    case "failed":
      return { node: "failed", turnItem: "failed", completed: true };
    case "declined":
      return {
        node: "cancelled",
        turnItem: "cancelled",
        completed: true,
      };
  }
}

/**
 * The composers let a skill be typed with any currency sigil (`€review`), but
 * Codex only parses `$name` as a skill mention.
 */
function codexSkillMentionText(text: string): string {
  return text.replace(SKILL_MENTION_PATTERN, "$1$$$2");
}

function mentionsCodexSkill(text: string, skillNames: ReadonlySet<string>): boolean {
  return matchSkillMentions(text).some(({ name }) => skillNames.has(name));
}

/** A skill named only in a quoted reply is not invoked. Quotes are removed only after a match. */
function steerInvokesCodexSkill(text: string, skillNames: ReadonlySet<string>): boolean {
  return (
    mentionsCodexSkill(text, skillNames) &&
    mentionsCodexSkill(userTextOfExpandedCitations(text), skillNames)
  );
}

const BACKGROUND_COMMAND_DETAIL_COMMAND_MAX_LENGTH = 200;
const BACKGROUND_COMMAND_DETAIL_OUTPUT_TAIL_MAX_LENGTH = 1_000;

function codexBackgroundCommandDetail(item: {
  readonly command: string;
  readonly exitCode?: number | null | undefined;
  readonly aggregatedOutput?: string | null | undefined;
}): string {
  // Codex rejects a turn/start with a lone surrogate and never answers it, so cut on code points.
  let commandEnd = BACKGROUND_COMMAND_DETAIL_COMMAND_MAX_LENGTH;
  const finalCommandUnit = item.command.charCodeAt(commandEnd - 1);
  if (finalCommandUnit >= 0xd800 && finalCommandUnit <= 0xdbff) commandEnd -= 1;
  const command =
    item.command.length > BACKGROUND_COMMAND_DETAIL_COMMAND_MAX_LENGTH
      ? `${item.command.slice(0, commandEnd)}...`
      : item.command;
  const exit =
    item.exitCode === null || item.exitCode === undefined ? "" : ` (exit ${item.exitCode})`;
  const output = (item.aggregatedOutput ?? "").trimEnd();
  let outputStart = output.length - BACKGROUND_COMMAND_DETAIL_OUTPUT_TAIL_MAX_LENGTH;
  const firstOutputUnit = output.charCodeAt(outputStart);
  if (firstOutputUnit >= 0xdc00 && firstOutputUnit <= 0xdfff) outputStart += 1;
  const outputTail = outputStart > 0 ? `...${output.slice(outputStart)}` : output;
  const header = `Background command completed${exit}: ${command}`;
  return outputTail.length === 0 ? header : `${header}\n\nOutput tail:\n${outputTail}`;
}

// Codex spawns can omit the prompt, which registers as an empty string.
function codexNativeSubagentLabel(task: OrchestrationV2Subagent): string | undefined {
  return task.title?.trim() || task.prompt.trim() || undefined;
}

function codexNativeSubagentDetail(task: OrchestrationV2Subagent): string {
  const header = `Subagent ${task.status}: ${codexNativeSubagentLabel(task) ?? task.id}`;
  return task.result == null || task.result.length === 0
    ? header
    : `${header}\n\nResult:\n${task.result}`;
}

export interface CodexDynamicToolProjection extends McpToolPresentation {
  readonly toolName: string;
  readonly title?: string;
  readonly input: unknown;
  readonly output?: unknown;
  readonly status: OrchestrationV2TurnItem["status"];
}

function codexMcpToolOutput(
  item: Extract<CodexDynamicToolItem, { readonly type: "mcpToolCall" }>,
): unknown | undefined {
  const resultOutput =
    item.result == null
      ? undefined
      : isCodexSoundTool(item)
        ? codexSoundText(item.result)
        : mcpToolResultOutput(item.result);

  if (item.error === null || item.error === undefined) {
    return resultOutput;
  }
  return resultOutput === undefined
    ? { error: item.error.message }
    : { error: item.error.message, result: resultOutput };
}

// A hung MCP resource read must not hold run ingestion open.
const MCP_APP_CAPTURE_TIMEOUT = "20 seconds";
// Session setup and turn start requests answer promptly; silence this long means a wedged app-server.
const CODEX_APP_SERVER_REQUEST_DEADLINE = "2 minutes";

class CodexAppServerUnresponsiveError extends Schema.TaggedError<CodexAppServerUnresponsiveError>()(
  "CodexAppServerUnresponsiveError",
  { method: Schema.String },
) {
  override get message() {
    return `Codex app-server did not answer ${this.method} within ${CODEX_APP_SERVER_REQUEST_DEADLINE}.`;
  }
}

class CodexAppServerRetiredError extends Schema.TaggedError<CodexAppServerRetiredError>()(
  "CodexAppServerRetiredError",
  {},
) {
  override get message() {
    return "Codex app-server was retired and accepts no new work.";
  }
}

// Codex reports a compaction's turn within milliseconds, also with hanging MCP servers or a loaded CPU.
const CODEX_STOPPED_COMPACTION_DEADLINE = "30 seconds";

class CodexStoppedCompactionError extends Schema.TaggedError<CodexStoppedCompactionError>()(
  "CodexStoppedCompactionError",
  {},
) {
  override get message() {
    return `Codex app-server did not answer the stopped /compact within ${CODEX_STOPPED_COMPACTION_DEADLINE}.`;
  }
}

function codexMcpAppResourceUri(item: CodexDynamicToolItem): string | undefined {
  if (item.type !== "mcpToolCall") return undefined;
  const uri = item.mcpAppUi?.resourceUri ?? item.mcpAppResourceUri ?? item.appContext?.resourceUri;
  return typeof uri === "string" && uri.startsWith(MCP_APP_RESOURCE_SCHEME) ? uri : undefined;
}

const CODEX_IMAGE_DATA_URL = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i;

function codexDynamicToolOutput(
  item: Extract<CodexDynamicToolItem, { readonly type: "dynamicToolCall" }>,
): unknown | undefined {
  if (item.contentItems !== null && item.contentItems !== undefined) {
    return item.contentItems.map((content) => {
      if (content.type !== "inputImage") return content;
      const match = CODEX_IMAGE_DATA_URL.exec(content.imageUrl);
      return match?.[1] && match[2]
        ? { type: "image", mimeType: match[1].toLowerCase(), data: match[2] }
        : content;
    });
  }
  return item.success === false ? { success: false } : undefined;
}

const projectCodexDynamicToolItem = Effect.fn("CodexAdapter.projectDynamicToolItem")(function* (
  item: CodexDynamicToolItem,
): Effect.fn.Return<CodexDynamicToolProjection, never, Digest.Digest> {
  const output =
    item.type === "mcpToolCall" ? codexMcpToolOutput(item) : codexDynamicToolOutput(item);
  const toolName =
    item.type === "mcpToolCall"
      ? `${item.server}.${item.tool}`
      : [trimText(item.namespace), item.tool].filter(Boolean).join(".");
  const presentation: McpToolPresentation =
    item.type === "mcpToolCall" ? yield* mcpToolPresentation(item) : {};
  const title =
    dynamicToolTitle(toolName, item.arguments, presentation.title) ?? presentation.title;
  const toolSurface = presentation.toolSurface ?? dynamicToolSurface(toolName, item.arguments);
  const toolSource =
    toolSurface === "computer" && presentation.toolSource?.kind !== "computer"
      ? COMPUTER_USE_TOOL_SOURCE
      : presentation.toolSource;
  const projection: CodexDynamicToolProjection = {
    ...presentation,
    ...(toolSurface ? { toolSurface } : {}),
    ...(toolSource ? { toolSource } : {}),
    toolName,
    ...(title ? { title } : {}),
    input: item.arguments,
    status: codexItemStatus(item.status).turnItem,
  };
  return output === undefined ? projection : { ...projection, output };
});

function codexNativeItemRef(nativeItemId: string) {
  return {
    driver: CODEX_PROVIDER,
    nativeId: nativeItemId,
    strength: "strong" as const,
  };
}

function trimText(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function nonEmptyText(value: string | null | undefined, fallback: string): string {
  return trimText(value) ?? fallback;
}

function codexPlanStepStatus(
  status: CodexSchema.V2TurnPlanStepStatus,
): OrchestrationV2PlanStep["status"] {
  switch (status) {
    case "completed":
      return "completed";
    case "inProgress":
      return "running";
    case "pending":
      return "pending";
  }
}

function approvalDecisionToLegacyReviewDecision(
  decision: ProviderApprovalDecision,
): CodexSchema.ReviewDecision {
  switch (decision) {
    case "accept":
      return "approved";
    case "acceptForSession":
    case "acceptAlways":
      return "approved_for_session";
    case "decline":
      return { denied: { rejection: "User declined the request." } };
    case "cancel":
      return "abort";
  }
}

function providerRequestKindFromPermissions(
  permissions: CodexSchema.PermissionsRequestApprovalParams["permissions"],
): ProviderRequestKind {
  // Codex leaves the legacy `read`/`write` lists out when a path is a glob or
  // special path, and is replacing them with `entries`.
  const requests = (access: "read" | "write") =>
    (permissions.fileSystem?.[access]?.length ?? 0) > 0 ||
    permissions.fileSystem?.entries?.some((entry) => entry.access === access);
  if (requests("write")) {
    return "file-change";
  }
  if (requests("read")) {
    return "file-read";
  }
  return "command";
}

function permissionsResponseFromDecision(input: {
  readonly decision: ProviderApprovalDecision;
  readonly permissions: CodexSchema.PermissionsRequestApprovalParams["permissions"];
}): CodexSchema.PermissionsRequestApprovalResponse {
  if (input.decision !== "accept" && input.decision !== "acceptForSession") {
    return { permissions: {}, scope: "turn" };
  }

  return {
    permissions: input.permissions,
    scope: input.decision === "acceptForSession" ? "session" : "turn",
  };
}

function answerValueToStrings(value: unknown): ReadonlyArray<string> {
  if (Array.isArray(value)) {
    return value.map((item) => String(item));
  }
  if (typeof value === "string") {
    return [value];
  }
  if (value === null || value === undefined) {
    return [];
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return [String(value)];
  }
  return [JSON.stringify(value)];
}

function toCodexUserInputAnswers(
  answers: ProviderUserInputAnswers,
  nativeQuestionIds: ReadonlyMap<string, string>,
): CodexSchema.ToolRequestUserInputResponse["answers"] {
  return Object.fromEntries(
    Object.entries(answers).flatMap(([questionId, value]) => {
      const nativeId = nativeQuestionIds.get(questionId);
      return nativeId === undefined
        ? []
        : [[nativeId, { answers: [...answerValueToStrings(value)] }]];
    }),
  );
}

function compactStrings(values: ReadonlyArray<string | null | undefined>): ReadonlyArray<string> {
  // Codex derives the item's `query` from its action, so it often repeats an action value.
  return [
    ...new Set(
      values.flatMap((value) => {
        const trimmed = trimText(value);
        return trimmed === undefined ? [] : [trimmed];
      }),
    ),
  ];
}

function webSearchPatterns(item: CodexWebSearchItem): ReadonlyArray<string> {
  if (item.action === null || item.action === undefined) {
    return compactStrings([item.query]);
  }

  switch (item.action.type) {
    case "search":
      return compactStrings([...(item.action.queries ?? []), item.action.query, item.query]);
    case "openPage":
      return compactStrings([item.action.url, item.query]);
    case "findInPage":
      return compactStrings([item.action.pattern, item.action.url, item.query]);
    case "other":
      return compactStrings([item.query]);
  }
}

const decodeTurnApprovalPolicy = Schema.decodeUnknownEffect(
  Schema.Union([CodexSchema.V2AskForApproval, Schema.Null]),
);
const decodeTurnSandboxPolicy = Schema.decodeUnknownEffect(
  Schema.Union([CodexSchema.V2SandboxPolicy, Schema.Null]),
);
const decodeTurnReasoningEffort = Schema.decodeUnknownEffect(
  Schema.Union([CodexSchema.V2ReasoningEffort, Schema.Null]),
);

type CodexTurnStartParams = typeof CodexClient.V2TurnStartParams.Type;
const decodeCodexTurnStartParams = Schema.decodeUnknownEffect(CodexClient.V2TurnStartParams);
const isProviderMcpSignInError = Schema.is(ProviderMcpSignInError);
const isProviderAdapterRuntimeRequestResponseError = Schema.is(
  ProviderAdapter.ProviderAdapterRuntimeRequestResponseError,
);

function codexRuntimeModeTurnDefaults(runtimeMode: RuntimeMode): {
  readonly approvalPolicy: CodexSchema.V2AskForApproval;
  readonly approvalsReviewer: CodexSchema.V2ApprovalsReviewer;
  readonly sandboxPolicy: CodexSchema.V2SandboxPolicy;
} {
  switch (runtimeMode) {
    case "approval-required":
      return {
        approvalPolicy: "untrusted",
        approvalsReviewer: "user",
        sandboxPolicy: {
          type: "readOnly",
        },
      };
    case "auto-accept-edits":
      return {
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        sandboxPolicy: {
          type: "workspaceWrite",
        },
      };
    case "auto":
      return {
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandboxPolicy: {
          type: "workspaceWrite",
        },
      };
    case "full-access":
      return {
        // `never` also rejects browser and app access prompts before the client sees them.
        approvalPolicy: {
          granular: {
            mcp_elicitations: true,
            request_permissions: false,
            rules: false,
            sandbox_approval: false,
            skill_approval: false,
          },
        },
        approvalsReviewer: "user",
        sandboxPolicy: {
          type: "dangerFullAccess",
        },
      };
  }
}

const codexTurnPermissions = Effect.fnUntraced(function* (
  runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
  captain = false,
) {
  // Codex always offers `apply_patch`; only the sandbox keeps a captain from editing.
  if (captain) {
    return {
      approvalPolicy: "never" as const,
      approvalsReviewer: "user" as const,
      sandboxPolicy: { type: "readOnly" as const },
    };
  }
  const runtimeModeDefaults = codexRuntimeModeTurnDefaults(runtimePolicy.runtimeMode);
  const approvalPolicy =
    runtimePolicy.approvalPolicy === undefined
      ? runtimeModeDefaults.approvalPolicy
      : yield* decodeTurnApprovalPolicy(runtimePolicy.approvalPolicy);
  const baseSandboxPolicy =
    runtimePolicy.sandboxPolicy === undefined
      ? runtimeModeDefaults.sandboxPolicy
      : yield* decodeTurnSandboxPolicy(runtimePolicy.sandboxPolicy);
  const extraRoots = runtimePolicy.workspace?.extraRoots ?? [];
  const sandboxPolicy =
    baseSandboxPolicy?.type === "workspaceWrite" && extraRoots.length > 0
      ? {
          ...baseSandboxPolicy,
          writableRoots: [...new Set([...(baseSandboxPolicy.writableRoots ?? []), ...extraRoots])],
        }
      : baseSandboxPolicy;
  return {
    approvalPolicy,
    approvalsReviewer: runtimeModeDefaults.approvalsReviewer,
    sandboxPolicy,
  };
});

/**
 * A run's permissions as `thread/resume` takes them. Codex continues an active goal on load with
 * the thread's last permissions, before the run's turn can set them. A load takes a sandbox mode
 * only, and a mode reads its details from the user's config, so any sandbox but full access
 * loads read-only: the turn Codex starts must never get more than the run's turn gets.
 */
const codexLoadPermissions = Effect.fnUntraced(function* (
  runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
  captain: boolean,
) {
  const { approvalPolicy, approvalsReviewer, sandboxPolicy } = yield* codexTurnPermissions(
    runtimePolicy,
    captain,
  );
  return {
    approvalsReviewer,
    // A null policy leaves the choice to Codex, on a turn and on a load alike.
    ...(approvalPolicy == null ? {} : { approvalPolicy }),
    ...(sandboxPolicy == null
      ? {}
      : {
          sandbox: sandboxPolicy.type === "dangerFullAccess" ? "danger-full-access" : "read-only",
        }),
  };
});

const isCodexCyberAccessProgram = Schema.is(CodexSchema.V2CyberAccessProgram);

function codexCyberAccess(
  models: ReadonlyArray<ServerProviderModel>,
  model: string,
): { readonly defaultProgram: string | undefined } | undefined {
  const descriptor = models
    .find((candidate) => candidate.slug === model)
    ?.capabilities?.optionDescriptors?.find((candidate) => candidate.id === "cyberAccessProgram");
  return descriptor?.type === "select" ? { defaultProgram: descriptor.currentValue } : undefined;
}

// Without an explicit effort Codex falls back to config.toml, which may name one the model rejects.
/** What an option nobody picked shows as: the user's Codex config, else the catalog default. */
function codexOptionDefault(
  models: ReadonlyArray<ServerProviderModel>,
  model: string,
  id: "reasoningEffort" | "serviceTier",
): string | undefined {
  const descriptor = models
    .find((candidate) => candidate.slug === model)
    ?.capabilities?.optionDescriptors?.find((candidate) => candidate.id === id);
  return descriptor?.type === "select" ? descriptor.currentValue : undefined;
}

function codexReasoningEffort(
  models: ReadonlyArray<ServerProviderModel>,
  modelSelection: ModelSelection,
): string | undefined {
  return (
    getModelSelectionStringOptionValue(modelSelection, "reasoningEffort") ??
    codexOptionDefault(models, modelSelection.model, "reasoningEffort") ??
    codexDefaultReasoningEffortOverride(modelSelection.model)
  );
}

// Retries and resumes can reuse the original message without a new submission.
function codexTurnTrigger(
  turn: ProviderAdapter.ProviderAdapterTurnInput,
): "user" | "automation" | "agent" | undefined {
  if (turn.resume === true || turn.restartContinuationOfRunId !== undefined) return undefined;
  const { createdBy, creationSource, scheduledTaskId, senderThreadId } = turn.message;
  // A task inherits its author's identity, including on manual and webhook runs.
  if (scheduledTaskId !== undefined) return "automation";
  if (createdBy === "agent" && (senderThreadId !== undefined || creationSource === "mcp")) {
    return "agent";
  }
  // T3's own notifications, such as pull request watch updates and delegated task results.
  if (createdBy === "agent" && creationSource === "server") return "automation";
  if (createdBy === "user" && (creationSource === "web" || creationSource === "mobile")) {
    return "user";
  }
  return undefined;
}

export const buildCodexTurnStartParams = Effect.fn("CodexAdapter.buildCodexTurnStartParams")(
  function* (input: {
    readonly nativeThreadId: string;
    readonly codexInput: ReadonlyArray<CodexSchema.V2UserInput>;
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
    readonly modelSelection: ModelSelection;
    readonly models?: ReadonlyArray<ServerProviderModel>;
    readonly hasT3Mcp?: boolean;
    readonly captain?: boolean;
    readonly agentFeedback?: AgentFeedbackMode;
    readonly browserToolsAvailable?: boolean;
    readonly deviceToolsAvailable?: boolean;
    readonly homeWidgetsAvailable?: boolean;
    readonly subscriptionSharing?: boolean;
    readonly appContext?: ProviderAdapter.ProviderAdapterTurnInput["appContext"];
    /** Set only for a model that offers Cyber Access; custom models never do. */
    readonly cyberAccess?: { readonly defaultProgram: string | undefined } | undefined;
    /** The user's `model_reasoning_summary` from the Codex config, when set. */
    readonly configuredReasoningSummary?: CodexSchema.V2ReasoningSummary;
  }) {
    const { approvalPolicy, approvalsReviewer, sandboxPolicy } = yield* codexTurnPermissions(
      input.runtimePolicy,
      input.captain,
    );
    const selectedEffort = codexReasoningEffort(input.models ?? [], input.modelSelection);
    const effort =
      selectedEffort === undefined ? undefined : yield* decodeTurnReasoningEffort(selectedEffort);
    // ChatGPT subscription sharing rejects service tiers.
    const serviceTier =
      input.subscriptionSharing === true
        ? undefined
        : getCodexServiceTierOptionValue(input.modelSelection);
    // A chosen program goes as is, even one the model lacks, so Codex rejects it visibly.
    const cyberAccessProgram =
      input.cyberAccess === undefined
        ? undefined
        : [
            getModelSelectionStringOptionValue(input.modelSelection, "cyberAccessProgram"),
            input.cyberAccess.defaultProgram,
          ].find(isCodexCyberAccessProgram);
    // MCP-written app context must be quoted user input, not developer instructions.
    const appContext = Object.fromEntries(
      (input.appContext ?? []).map((entry) => [
        entry.key,
        { kind: "untrusted" as const, value: entry.text },
      ]),
    );
    const t3Context =
      input.hasT3Mcp === true
        ? buildCodexAdditionalContext(
            {
              model: input.modelSelection.model,
              reasoningEffort: effort ?? undefined,
              agentFeedback: input.agentFeedback ?? "off",
            },
            {
              browser: input.browserToolsAvailable ?? true,
              device: input.deviceToolsAvailable ?? false,
              nativeSubagents: input.subscriptionSharing !== true,
              homeWidgets: input.homeWidgetsAvailable === true,
              captain: input.captain === true,
            },
          )
        : undefined;
    // Its own entry, so the folder list reaches the model without T3 Code's MCP tools too.
    const workspaceInstructions = buildWorkspaceInstructions(input.runtimePolicy);
    const workspaceContext =
      workspaceInstructions === ""
        ? undefined
        : { t3_code_workspace: { kind: "application" as const, value: workspaceInstructions } };
    const additionalContext =
      t3Context === undefined &&
      workspaceContext === undefined &&
      Object.keys(appContext).length === 0
        ? undefined
        : { ...t3Context, ...workspaceContext, ...appContext };
    return yield* decodeCodexTurnStartParams({
      threadId: input.nativeThreadId,
      input: input.codexInput,
      ...(additionalContext ? { additionalContext } : {}),
      cwd: input.runtimePolicy.cwd,
      model: input.modelSelection.model,
      // Catalogues can default summaries to "none", and turn/start overrides the user's config,
      // so pass theirs through or `auto`: some providers (Amazon Bedrock) reject `detailed`.
      summary: input.configuredReasoningSummary ?? "auto",
      // Omitting the reviewer on resume preserves the previous Auto reviewer.
      approvalsReviewer,
      ...(approvalPolicy === undefined ? {} : { approvalPolicy }),
      ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
      ...(effort === undefined ? {} : { effort }),
      ...(serviceTier === undefined ? {} : { serviceTier }),
      // Codex keeps no per-thread choice for this, so every turn must carry it.
      ...(cyberAccessProgram === undefined ? {} : { cyberAccessProgram }),
      // Codex supplies its own mode instructions; send both modes to clear Plan on exit.
      collaborationMode: {
        mode: input.runtimePolicy.interactionMode,
        settings: {
          model: input.modelSelection.model,
          ...(effort === undefined ? {} : { reasoning_effort: effort }),
        },
      },
    });
  },
);

function providerSession(input: {
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly cwd: string | null;
  readonly model: string;
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderSession {
  return {
    id: input.providerSessionId,
    driver: CODEX_PROVIDER,
    providerInstanceId: input.providerInstanceId,
    status: "ready",
    cwd: input.cwd ?? process.cwd(),
    model: input.model,
    capabilities: CodexProviderCapabilities,
    createdAt: input.now,
    updatedAt: input.now,
    lastError: null,
  };
}

/** Codex names an expired sign-in, but a missing one only in text that says to run `codex mcp login`. */
const codexMcpStartupNeedsSignIn = (payload: {
  readonly failureReason?: string | null;
  readonly error?: string | null;
}) =>
  payload.failureReason === "reauthenticationRequired" ||
  (payload.error ?? "").includes("mcp login");

/** A sign-in Codex started, waiting for its callback page on this machine to be opened. */
interface CodexMcpSignIn {
  readonly redirectUri: string;
  readonly state: string;
  readonly succeeded: Deferred.Deferred<boolean>;
}

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

const getNativeThreadId = Effect.fn("CodexAdapter.getNativeThreadId")(function* (
  providerThread: OrchestrationV2ProviderThread,
) {
  const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
  if (nativeThreadId === undefined || nativeThreadId === null) {
    return yield* toProtocolError(
      `Provider thread ${providerThread.id} is missing a native Codex thread id.`,
    );
  }
  return nativeThreadId;
});

function providerThreadFromCodexThread(input: {
  readonly appThreadId: ThreadId | null;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly ownerNodeId: OrchestrationV2ProviderThread["ownerNodeId"];
  readonly providerSessionId: OrchestrationV2ProviderThread["providerSessionId"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly thread: {
    readonly createdAt: number;
    readonly forkedFromId?: string | null;
    readonly id: string;
    readonly updatedAt: number;
  };
  readonly forkedFrom?: OrchestrationV2ProviderThread["forkedFrom"];
}): OrchestrationV2ProviderThread {
  return {
    id: input.idAllocator.derive.providerThread({
      driver: CODEX_PROVIDER,
      nativeThreadId: input.thread.id,
    }),
    driver: CODEX_PROVIDER,
    providerInstanceId: input.providerInstanceId,
    providerSessionId: input.providerSessionId,
    appThreadId: input.appThreadId,
    ownerNodeId: input.ownerNodeId,
    nativeThreadRef: {
      driver: CODEX_PROVIDER,
      nativeId: input.thread.id,
      strength: "strong" as const,
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: input.forkedFrom ?? null,
    createdAt: codexTimestamp(input.thread.createdAt),
    updatedAt: codexTimestamp(input.thread.updatedAt),
  };
}

// /goal control turns never reach Codex and must not count toward native rollback.
const isTerminalProviderTurn = (turn: OrchestrationV2ProviderTurn): boolean =>
  turn.nativeTurnRef !== null &&
  (turn.status === "completed" ||
    turn.status === "interrupted" ||
    turn.status === "failed" ||
    turn.status === "cancelled");

class CodexGoalObjectiveTooLongError extends Schema.TaggedError<CodexGoalObjectiveTooLongError>()(
  "CodexGoalObjectiveTooLongError",
  { length: Schema.Number, limit: Schema.Number },
) {
  override get message() {
    return `The goal objective is ${this.length} characters; Codex supports at most ${this.limit}. Shorten it and send /goal again. The current goal was not changed.`;
  }
}

function validateCodexGoalObjective(objective: string) {
  let length = 0;
  for (const _ of objective) length++;
  return length > CodexSchema.MAX_THREAD_GOAL_OBJECTIVE_CHARS
    ? Effect.fail(
        new CodexGoalObjectiveTooLongError({
          length,
          limit: CodexSchema.MAX_THREAD_GOAL_OBJECTIVE_CHARS,
        }),
      )
    : Effect.void;
}

type CodexThreadGoal = CodexSchema.V2ThreadGoalUpdatedNotification["goal"];

const CODEX_GOAL_STATUSES = {
  active: "active",
  paused: "paused",
  blocked: "blocked",
  usageLimited: "usage_limited",
  budgetLimited: "budget_limited",
  complete: "complete",
} as const satisfies Record<CodexThreadGoal["status"], OrchestrationV2ProviderGoal["status"]>;

function providerGoalFromCodex(goal: CodexThreadGoal): OrchestrationV2ProviderGoal | null {
  const objective = goal.objective.trim();
  if (objective.length === 0) return null;
  return {
    objective,
    status: CODEX_GOAL_STATUSES[goal.status],
    startedAt: DateTime.formatIso(DateTime.makeUnsafe(goal.createdAt * 1_000)),
    tokensUsed: Math.max(0, goal.tokensUsed),
    tokenBudget: goal.tokenBudget ?? null,
    timeUsedSeconds: Math.max(0, goal.timeUsedSeconds),
  };
}

const providerGoalsEqual = Schema.toEquivalence(Schema.NullOr(OrchestrationV2ProviderGoal));

function describeCodexGoal(goal: OrchestrationV2ProviderGoal): string {
  return `Goal ${goal.status.replace("_", " ")}: ${goal.objective}`;
}

/**
 * The message for the turn that continues a goal after a restart. Codex records the stopped turns
 * as interrupted on purpose, so an empty turn reads to the agent as a request to stop the goal.
 */
function withRestartGoalContext(
  message: ProviderAdapter.ProviderAdapterTurnMessage,
  goal: OrchestrationV2ProviderGoal,
) {
  const context = `This thread's goal was not paused or changed, and it is still active. Do not call create_goal. For context, the goal is: ${goal.objective}`;
  return {
    ...message,
    text: message.text === "" ? context : `${message.text}\n\n${context}`,
  };
}

// Codex starts the next goal turn milliseconds after the last one completes.
const CODEX_GOAL_CONTINUATION_GRACE = "5 seconds";

const providerTurnsForThread = (
  providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  providerThread: OrchestrationV2ProviderThread,
): ReadonlyArray<OrchestrationV2ProviderTurn> =>
  providerTurns.filter((turn) => turn.providerThreadId === providerThread.id);

const terminalTurnsAfterBoundary = (
  providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  providerTurnId: ProviderTurnId,
): ReadonlyArray<OrchestrationV2ProviderTurn> | null => {
  const boundaryTurn = providerTurns.find((turn) => turn.id === providerTurnId);
  if (boundaryTurn === undefined) {
    return null;
  }

  return providerTurns.filter(
    (turn) => turn.ordinal > boundaryTurn.ordinal && isTerminalProviderTurn(turn),
  );
};

const resolveCodexForkRollbackTurnCount = Effect.fn("CodexAdapter.resolveForkRollbackTurnCount")(
  function* (input: ProviderAdapter.ProviderAdapterForkThreadInput) {
    if (input.providerTurnId === undefined || input.sourceProviderTurns === undefined) {
      return 0;
    }

    const rollbackTurns = terminalTurnsAfterBoundary(
      providerTurnsForThread(input.sourceProviderTurns, input.sourceProviderThread),
      input.providerTurnId,
    );
    if (rollbackTurns === null) {
      return yield* new ProviderAdapter.ProviderAdapterForkThreadError({
        driver: CODEX_PROVIDER,
        providerThreadId: input.sourceProviderThread.id,
        cause: `Cannot fork Codex thread from provider turn ${input.providerTurnId}: source turn was not found in provider thread ${input.sourceProviderThread.id}.`,
      });
    }

    return rollbackTurns.length;
  },
);

/** Codex lastTurnId is inclusive, atomically omitting later turns even in paginated threads. */
export const resolveCodexForkBoundary = Effect.fn("CodexAdapter.resolveForkBoundary")(function* (
  input: ProviderAdapter.ProviderAdapterForkThreadInput,
) {
  const rollbackTurnCount = yield* resolveCodexForkRollbackTurnCount(input);
  if (input.providerTurnId === undefined || input.sourceProviderTurns === undefined) {
    return { lastTurnId: undefined, rollbackTurnCount };
  }

  const boundaryTurn = providerTurnsForThread(
    input.sourceProviderTurns,
    input.sourceProviderThread,
  ).find((turn) => turn.id === input.providerTurnId);
  const nativeTurnId = boundaryTurn?.nativeTurnRef?.nativeId;
  if (nativeTurnId === null || nativeTurnId === undefined) {
    return { lastTurnId: undefined, rollbackTurnCount };
  }

  return { lastTurnId: nativeTurnId, rollbackTurnCount: 0 };
});

const isCodexThreadList = Schema.is(
  Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) }),
);

// The generated thread/list params omit includedThreadIds. Older servers can ignore
// the filter, so only a matching ID confirms an archive from a previous session.
const wasArchivedByCodex = Effect.fn("CodexAdapter.wasArchivedByCodex")(function* (
  raw: Pick<CodexClient.CodexAppServerClient["Service"]["raw"], "request">,
  threadId: string,
) {
  const result = yield* raw
    .request("thread/list", {
      archived: true,
      includedThreadIds: [threadId],
      modelProviders: [],
      useStateDbOnly: true,
      limit: 1,
    })
    .pipe(
      Effect.timeout("1 second"),
      Effect.orElseSucceed(() => null),
    );
  return isCodexThreadList(result) && result.data.some((thread) => thread.id === threadId);
});

/** Generated thread/read schemas omit historyMode; probe through the raw request channel. */
const CodexThreadHistoryMetadata = Schema.Struct({
  thread: Schema.Struct({
    historyMode: Schema.optionalKey(Schema.Literals(["legacy", "paginated"])),
    status: Schema.optionalKey(Schema.Struct({ type: Schema.String })),
    cwd: Schema.optionalKey(Schema.String),
  }),
});
const decodeCodexThreadHistoryMetadata = Schema.decodeUnknownEffect(CodexThreadHistoryMetadata);

const readCodexThreadHistoryMetadata = Effect.fn("CodexAdapter.readThreadHistoryMetadata")(
  function* (
    raw: Pick<CodexClient.CodexAppServerClient["Service"]["raw"], "request">,
    threadId: string,
  ) {
    const response = yield* raw.request("thread/read", { threadId, includeTurns: false });
    const metadata = yield* decodeCodexThreadHistoryMetadata(response).pipe(
      Effect.mapError((error) =>
        CodexErrors.CodexAppServerRequestError.invalidPayload(
          "thread/read",
          "decode-payload",
          error,
        ),
      ),
    );
    return {
      historyMode: metadata.thread.historyMode,
      loaded: metadata.thread.status?.type !== "notLoaded",
      cwd: metadata.thread.cwd,
    };
  },
);

const resolveCodexRollbackTurns = Effect.fn("CodexAdapter.resolveRollbackTurns")(function* (
  input: ProviderAdapter.ProviderAdapterRollbackThreadInput,
) {
  const providerTurns = input.providerThreadTurns;
  switch (input.target.type) {
    case "thread_start":
      return providerTurns.filter(isTerminalProviderTurn);
    case "provider_turn": {
      if (input.target.providerTurn.providerThreadId !== input.providerThread.id) {
        return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
          driver: CODEX_PROVIDER,
          providerThreadId: input.providerThread.id,
          cause: `Cannot roll back Codex thread ${input.providerThread.id} to provider turn ${input.target.providerTurn.id}: target turn belongs to provider thread ${input.target.providerTurn.providerThreadId}.`,
        });
      }

      const rollbackTurns = terminalTurnsAfterBoundary(providerTurns, input.target.providerTurn.id);
      if (rollbackTurns === null) {
        return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
          driver: CODEX_PROVIDER,
          providerThreadId: input.providerThread.id,
          cause: `Cannot roll back Codex thread ${input.providerThread.id} to provider turn ${input.target.providerTurn.id}: target turn was not found in durable provider turn history.`,
        });
      }

      return rollbackTurns;
    }
  }
});

export const resolveCodexRollbackTurnCount = Effect.fn("CodexAdapter.resolveRollbackTurnCount")(
  (input: ProviderAdapter.ProviderAdapterRollbackThreadInput) =>
    resolveCodexRollbackTurns(input).pipe(Effect.map((turns) => turns.length)),
);

function parseCodexRetryProgress(
  message: string,
): Pick<OrchestrationV2ProviderRetry, "attempt" | "maxAttempts"> | null {
  const match = /\b(\d+)\s*\/\s*(\d+)\b/u.exec(message);
  if (match?.[1] === undefined || match[2] === undefined) {
    return null;
  }
  const attempt = Number.parseInt(match[1], 10);
  const maxAttempts = Number.parseInt(match[2], 10);
  if (attempt < 1 || maxAttempts < 1) {
    return null;
  }
  return { attempt, maxAttempts };
}

// A proxy can reject an interrupt after its response ended. Codex reads that
// error on the next request, after recording the steer in the thread.
const decodeLateInterrupt = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("error"),
      status: Schema.Literal(400),
      error: Schema.Struct({
        type: Schema.Literal("invalid_request_error"),
        message: Schema.Literal("no active upstream websocket for response.interrupt"),
      }),
    }),
  ),
);

function codexErrorInfoCode(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value !== "object" || value === null) {
    return null;
  }
  return Object.keys(value)[0] ?? null;
}

type CodexErrorInfo = CodexSchema.V2CodexErrorInfo;

/**
 * Retry exhaustion only says why it failed through the last attempt's HTTP
 * status. Exhaustion on 429 is a usage or rate limit, so it keeps the Limited
 * state and resume controls; other statuses stay provider or transport errors.
 */
function codexExhaustionHttpStatus(errorInfo: CodexErrorInfo | null | undefined): number | null {
  return typeof errorInfo === "object" &&
    errorInfo !== null &&
    "responseTooManyFailedAttempts" in errorInfo
    ? (errorInfo.responseTooManyFailedAttempts.httpStatusCode ?? null)
    : null;
}

function codexErrorHttpStatus(errorInfo: CodexErrorInfo | null | undefined): number | null {
  const detail =
    typeof errorInfo === "object" && errorInfo !== null ? Object.values(errorInfo)[0] : undefined;
  return typeof detail === "object" &&
    detail !== null &&
    "httpStatusCode" in detail &&
    typeof detail.httpStatusCode === "number"
    ? detail.httpStatusCode
    : null;
}

function codexUsageLimitError(
  code: string | null,
  errorInfo: CodexErrorInfo | null | undefined,
): boolean {
  return (
    code === "usageLimitExceeded" ||
    code === "rateLimitExceeded" ||
    codexExhaustionHttpStatus(errorInfo) === 429
  );
}

function codexTerminalFailureClass(
  errorInfo: CodexErrorInfo | null | undefined,
  code: string | null,
) {
  if (codexUsageLimitError(code, errorInfo)) return "usage_limit";
  if (typeof errorInfo === "object" && errorInfo !== null) {
    const transport =
      "responseStreamDisconnected" in errorInfo
        ? errorInfo.responseStreamDisconnected
        : "responseStreamConnectionFailed" in errorInfo
          ? errorInfo.responseStreamConnectionFailed
          : "httpConnectionFailed" in errorInfo
            ? errorInfo.httpConnectionFailed
            : undefined;
    if (transport !== undefined && transport.httpStatusCode == null) return "transport_error";
  }
  return "provider_error";
}

function codexTerminalErrorNeedsEvidence(
  errorInfo: CodexErrorInfo | null | undefined,
  code: string | null,
) {
  return (
    code === "other" ||
    (code === "responseTooManyFailedAttempts" && codexExhaustionHttpStatus(errorInfo) === null)
  );
}

/**
 * Codex wraps structured service failures in generic turn errors. Preserve the
 * inner code and safe message; sharing allowance limits also change the class.
 */
function withCodexManagedFailure(
  failure: OrchestrationV2ProviderFailure,
  nativeError: unknown,
): OrchestrationV2ProviderFailure {
  const managed = classifyCodexManagedError(nativeError);
  return managed === undefined
    ? failure
    : {
        ...failure,
        message: managed.message,
        code: managed.code,
        ...(managed.usageLimit ? { class: "usage_limit" } : {}),
      };
}

function failureResetAt(
  failure: OrchestrationV2ProviderFailure,
  snapshot: CodexRateLimitSnapshot | undefined,
  /** Read the failure text against when Codex reported it; omit to use the snapshot only. */
  text?: { readonly failedAt: DateTime.Utc; readonly zone: DateTime.TimeZone },
) {
  // Sharing caps have no reset timestamp in the ordinary Codex allowance snapshot.
  if (classifyCodexManagedError(failure.code)?.usageLimit) return null;
  return (
    activeCodexUsageLimit(snapshot, text?.failedAt)?.resetAt ??
    (text === undefined ? null : codexMessageResetAt(failure.message, text.failedAt, text.zone))
  );
}

interface ActiveCodexTurnContext extends CodexSteerState {
  promptPending?: boolean;
  modelOutputSinceLateInterrupt?: true;
  hookStopReason?: string;
  appliedServiceTier?: string;
  turnRetryAttempts?: Partial<Record<"capacity" | "lateInterrupt", number>>;
  turnRetryPending?: Deferred.Deferred<ActiveCodexTurnContext | undefined>;
  closedCommandItemIds?: ReadonlySet<string>;
  cancelledImageItemIds?: Set<string>;
  /** Auto-review rationale by the command it denied; the declined item arrives after it. */
  autoReviewDenials?: Map<string, string>;
  recoveredProviderRetries?: number;
  /** The latest non-async reply to show text or complete; earlier unfinished ones are dropped. */
  latestAgentMessageId?: string;
  latestProviderFailure?: {
    readonly needsQuotaCheck?: boolean;
    readonly nativeMessage: string;
    readonly nativeCode: string | null;
    readonly errorInfo?: CodexErrorInfo | null;
    readonly failure: OrchestrationV2ProviderFailure;
  };
  readonly nativeStartReady?: Deferred.Deferred<void>;
  readonly input: ProviderAdapter.ProviderAdapterTurnInput;
  readonly projectionAppThread: OrchestrationV2AppThread;
  readonly projectionThreadId: ThreadId;
  readonly projectionRunId: ProviderAdapter.ProviderAdapterTurnInput["runId"] | null;
  readonly nativeTurnId: string;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly providerTurnId: ProviderTurnId;
  readonly providerTurnOrdinal: number;
  readonly providerNodeId: OrchestrationV2ExecutionNode["id"];
  readonly providerNodeStartedAt: DateTime.Utc | null;
  readonly itemParentNodeId: OrchestrationV2ExecutionNode["id"];
  readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly subagent: CodexSubagentThreadContext | null;
  readonly startedAt: DateTime.Utc;
  latestContextUsage?: ReturnType<typeof codexProviderTurnTokenUsage>;
  readonly compactionStartUsage: Map<string, { readonly usedTokens: number } | null>;
  readonly runningWebSearchItems: Map<string, CodexWebSearchItem>;
  readonly runningFileChangeItems: Map<
    string,
    Extract<CodexSchema.V2ThreadItem, { type: "fileChange" }>
  >;
  // Modern approval requests omit paths; keep the kinds without retaining patch bodies.
  readonly fileChangeKindsByItem: Map<string, CodexFileChangeKinds>;
  /** Items whose approval Stop found unanswered, so they never ran. */
  stoppedAwaitingApprovalItemIds?: Set<string>;
  readonly messagePhases: Map<string, "commentary" | "partial_answer" | "final_answer">;
  readonly asyncMessageIds: Set<string>;
  readonly finalAnswerItemIds: Set<string>;
  readonly completedFinalAnswerTexts: Set<string>;
  readonly itemPositions: Map<
    string,
    { readonly ordinal: number; readonly startedAt: DateTime.Utc }
  >;
}

function isDuplicateFinalAnswer(context: ActiveCodexTurnContext, itemId: string, text: string) {
  const completed = context.completedFinalAnswerTexts;
  // Non-OpenAI models can leave every message untagged, including intentional repeats.
  return (
    completed.size > 0 &&
    (text.length === 0 ||
      (context.messagePhases.get(itemId) === "final_answer" && completed.has(text)))
  );
}

interface ActiveCodexProviderRetry {
  readonly context?: ActiveCodexTurnContext;
  readonly nativeMessage: string;
  readonly nativeCode: string | null;
  readonly nativeDetails?: string;
  readonly errorInfo?: CodexErrorInfo | null;
  readonly retry: OrchestrationV2ProviderRetry;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly startedAt: DateTime.Utc;
  readonly itemOrdinal: number;
  readonly id: TurnItemId | undefined;
}

function retryRemainingMs(state: ActiveCodexProviderRetry, now: DateTime.Utc) {
  return Math.max(
    0,
    DateTime.toEpochMillis(state.startedAt) +
      PROVIDER_RETRY_BUDGET_MS -
      DateTime.toEpochMillis(now),
  );
}

// Each retry episode after a recovery gets its own row, placed after the turn's progress so far.
function codexFailureItemKey(context: ActiveCodexTurnContext): string {
  const key = `terminal-failure:${context.providerTurnId}`;
  return context.recoveredProviderRetries === undefined
    ? key
    : `${key}:${context.recoveredProviderRetries}`;
}

function codexFailureItemId(context: ActiveCodexTurnContext): TurnItemId | undefined {
  return context.recoveredProviderRetries === undefined
    ? undefined
    : IdAllocator.derive.turnItemFromProviderItem({
        driver: CODEX_PROVIDER,
        nativeItemId: codexFailureItemKey(context),
      });
}

function codexRetryTurnItem(
  activeContext: ActiveCodexTurnContext,
  state: ActiveCodexProviderRetry,
  status: Parameters<typeof makeProviderRetryTurnItem>[0]["status"],
  updatedAt: DateTime.Utc,
) {
  // A continuation keeps the retry row attached to the native turn that failed.
  const context = state.context ?? activeContext;
  return makeProviderRetryTurnItem({
    ...(state.id === undefined ? {} : { id: state.id }),
    driver: CODEX_PROVIDER,
    threadId: context.projectionThreadId,
    runId: context.projectionRunId,
    nodeId: context.providerNodeId,
    providerThreadId: context.providerThread.id,
    providerTurnId: context.providerTurnId,
    itemOrdinal: state.itemOrdinal,
    failure: state.failure,
    retry: state.retry,
    status,
    startedAt: state.startedAt,
    updatedAt,
  });
}

interface TrackedRunningCommandItem {
  readonly id: string;
  readonly command: string;
  readonly aggregatedOutput?: string;
  readonly processId?: string;
  /** The agent waits on this command (`t3_background_wait`). */
  readonly awaited?: true;
  /** Only the user can end it, such as a sign-in waiting for approval. */
  readonly needsUserAction?: true;
}

function isPersistentCodexDynamicTool(item: CodexDynamicToolItem): boolean {
  const input = item.arguments;
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return false;
  }
  return Reflect.get(input, "persistent") === true;
}

type CodexRootTerminalEvent = Extract<
  ProviderAdapter.ProviderAdapterEvent,
  { readonly type: "turn.terminal" }
>;

interface CodexGoalHold {
  readonly context: ActiveCodexTurnContext;
  readonly event: Extract<CodexRootTerminalEvent, { readonly failure: null }>;
  readonly completedTurn: OrchestrationV2ProviderTurn;
  readonly next: Deferred.Deferred<ActiveCodexTurnContext | undefined>;
}

interface DeferredCodexRootTerminal {
  readonly context: ActiveCodexTurnContext;
  readonly event: CodexRootTerminalEvent;
}

interface CodexSubagentThreadContext {
  parentContext: ActiveCodexTurnContext;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly childThread: OrchestrationV2AppThread;
  readonly subagentNodeId: OrchestrationV2ExecutionNode["id"];
  readonly childRootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly childThreadId: ThreadId;
  readonly nativeTurnIds: Set<string>;
  startedAt: DateTime.Utc;
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  readonly turnItemOrdinal: number;
  task: OrchestrationV2Subagent;
}

const rootCodexTurn = (
  context: ActiveCodexTurnContext,
): {
  readonly owner: ActiveCodexTurnContext;
  readonly subagent: CodexSubagentThreadContext | null;
} => {
  let owner = context;
  let subagent: CodexSubagentThreadContext | null = null;
  while (owner.subagent !== null) {
    subagent = owner.subagent;
    owner = owner.subagent.parentContext;
  }
  return { owner, subagent };
};

const isDescendantCodexTurn = (
  candidate: ActiveCodexTurnContext,
  ancestor: ActiveCodexTurnContext,
): boolean => {
  let parent = candidate.subagent?.parentContext;
  while (parent !== undefined) {
    if (parent === ancestor) {
      return true;
    }
    parent = parent.subagent?.parentContext;
  }
  return false;
};

const isSubagentOfProviderThread = (
  candidate: ActiveCodexTurnContext,
  providerThreadId: string,
): boolean => {
  let parent = candidate.subagent?.parentContext;
  while (parent !== undefined) {
    if (parent.providerThread.id === providerThreadId) return true;
    parent = parent.subagent?.parentContext;
  }
  return false;
};

interface PendingCodexSubagentTurnStarted {
  readonly nativeTurnId: string;
  readonly startedAt: DateTime.Utc;
}

type PendingCodexRuntimeRequest =
  | {
      readonly type: "approval";
      readonly requestKind: ProviderRequestKind;
      readonly decision: Deferred.Deferred<ProviderApprovalDecision, never>;
      /** The command or file change that cannot start before this is answered. */
      readonly gatedItem?: { readonly context: ActiveCodexTurnContext; readonly itemId: string };
    }
  | {
      readonly type: "user_input";
      readonly node: OrchestrationV2ExecutionNode;
      readonly request: OrchestrationV2RuntimeRequest;
      readonly turnItem: OrchestrationV2TurnItem;
      readonly answers: Deferred.Deferred<ProviderUserInputAnswers | "cancel" | "decline", never>;
    };

type CodexWebSearchItem = {
  readonly id: string;
  readonly type: "webSearch";
  readonly query?: string | null;
  readonly action?: CodexSchema.V2WebSearchAction | null;
};

export type CodexDynamicToolItem = Extract<
  CodexSchema.V2ThreadItem,
  { readonly type: "mcpToolCall" | "dynamicToolCall" }
>;

type CodexCollabAgentToolCallItem = Extract<
  CodexSchema.V2ThreadItem,
  { readonly type: "collabAgentToolCall" }
>;

type CodexSubAgentActivityItem = Extract<
  CodexSchema.V2ThreadItem,
  { readonly type: "subAgentActivity" }
>;

/** Codex still offers `apply_patch` and its subagents, which run without a shell and read-only. */
const CODEX_CAPTAIN_CONFIG = {
  "features.shell_tool": false,
  "features.unified_exec": false,
  "features.view_image": false,
  "features.image_generation": false,
  "features.multi_agent": false,
  "features.multi_agent_v2": false,
  "features.apps": false,
  "features.plugins": false,
  web_search: "disabled",
} as const;

/** MCP startup grace in milliseconds; the 1 s default excludes cold npx/uvx servers from the first model request. */
export const CODEX_THREAD_CONFIG = {
  "tools.update_plan.enabled": true,
  mcp_optional_startup_grace_ms: 10_000,
  // Tool calls stop waiting on the detailed reasoning summary. Codex applies it only to its
  // built-in OpenAI provider and sends each summary section whole, not as token deltas.
  "features.concurrent_reasoning_summaries": true,
} as const;

// Without this feature Codex ignores tools/list_changed, so a thread keeps the MCP tools it started
// with. It is under development, so Codex would warn about it on every thread.
const CODEX_MCP_TOOL_REFRESH_CONFIG = {
  "features.mcp_tool_list_changed": true,
  suppress_unstable_features_warning: true,
} as const;

// Codex compacts beside the turn and swaps the result in at a step boundary, keeping what came
// after its cut. It decides when to start and drops a result the thread has moved past. The
// feature is under development, so Codex would warn about it on every thread.
const CODEX_BACKGROUND_COMPACTION_CONFIG = {
  "features.async_compaction": true,
  suppress_unstable_features_warning: true,
} as const;

// Codex starts compacting at 65% of the context window and has to stop the turn for it at 90%.
// Starting at 85% compacts about as rarely as the 90% limit and still finishes beside the turn;
// at 90% it would never run in the background. Codex 0.162 and the first 0.163 prereleases fail
// to load a thread whose feature is a table.
const CODEX_LATE_BACKGROUND_COMPACTION_CONFIG = {
  ...CODEX_BACKGROUND_COMPACTION_CONFIG,
  "features.async_compaction": { enabled: true, model_async_compact_threshold_percent: 85 },
} as const;

// request_secret can wait an hour; keep Codex's MCP timeout above that.
const CODEX_T3_MCP_TOOL_TIMEOUT_SEC = 65 * 60;
const CODEX_T3_MCP_SERVER = "t3-code";
// Holds T3 tools Codex must call directly, never from Code Mode. Calls arrive as
// `t3-code-direct.<tool>`; t3McpToolPresentation.ts must keep resolving that form.
const CODEX_T3_DIRECT_MCP_SERVER = "t3-code-direct";
// The names this adapter registers T3's MCP server under, and so the ones Codex gives for it.
const CODEX_T3_MCP_SERVERS: ReadonlySet<string> = new Set([
  CODEX_T3_MCP_SERVER,
  CODEX_T3_DIRECT_MCP_SERVER,
]);
const CODEX_DIRECT_ONLY_T3_TOOLS = [...McpProviderSession.CODEX_DIRECT_ONLY_T3_TOOLS];

/**
 * A command and its arguments, one per line, where a package runner starts the Playwright or Chrome
 * DevTools MCP server itself: only flags without a value stand before the package. A gateway that
 * gets the package as an argument, or as the value of an option, is another server.
 */
const BROWSER_MCP_START =
  /^(?:.*[\\/])?(?:npx|bunx|(?:pnpm|yarn)\ndlx|npm\nexec)\n(?:(?:-y|--yes|-q|--quiet|--bun|--)\n)*(?:@playwright\/mcp|chrome-devtools-mcp)(?:@[\w.^~-]+)?(?:\n|$)/;
/**
 * Codex saves a server's tool list under its env and then starts it only when an agent calls it,
 * but a thread's id in the env hides that list from every other thread. These two never read the
 * id. All others keep it: servers made for T3 Code read it, and it ties a dev server that one of
 * them starts to its thread.
 */
const isBrowserMcpServer = (server: { readonly command?: unknown; readonly args?: unknown }) =>
  Array.isArray(server.args) &&
  BROWSER_MCP_START.test(
    [String(server.command).replace(/\.(?:cmd|exe)$/, ""), ...server.args].join("\n"),
  );

/** One number per thread. Entries are never removed, so no number is given twice. */
const browserThreads = new Map<ThreadId, number>();
/**
 * Keeps a browser server private to its thread, as the id does for the others. Codex shares a
 * server that speaks MCP 2026-07-28 between threads with equal settings for it. The start limit
 * counts for that, but not for the saved list, so each thread adds its number in microseconds to
 * the limit its config sets, or to Codex's 30 seconds.
 */
const ownStartLimit = (threadId: ThreadId, seconds = 30) => {
  const number = browserThreads.get(threadId) ?? browserThreads.size + 1;
  browserThreads.set(threadId, number);
  return seconds + number / 1e6;
};

interface CodexMcpServerNames {
  /** The stdio servers, the ones Codex starts per thread. */
  readonly stdio: ReadonlyArray<string>;
  /** The browser servers, with the start limit in seconds that their config sets. */
  readonly browsers?: ReadonlyMap<string, number | undefined>;
  /** Every server, the ones a per-name override can reach. */
  readonly all: ReadonlyArray<string>;
  /**
   * The config was read and leaves `model_auto_compact_token_limit` unset. Codex stops the turn
   * to compact at that limit, so a background start above it would never run.
   */
  readonly defaultCompactLimit: boolean;
}

const NO_CODEX_MCP_SERVER_NAMES: CodexMcpServerNames = {
  stdio: [],
  all: [],
  defaultCompactLimit: false,
};

/** Names of the MCP servers in a `config/read` config. */
function codexMcpServerNames(config: {
  readonly mcp_servers?: unknown;
  readonly model_auto_compact_token_limit?: number | null;
}): CodexMcpServerNames {
  const defaultCompactLimit = config.model_auto_compact_token_limit == null;
  const mcpServers = config.mcp_servers;
  if (mcpServers === null || typeof mcpServers !== "object")
    return { ...NO_CODEX_MCP_SERVER_NAMES, defaultCompactLimit };
  // Codex splits config override keys on every dot.
  const entries = Object.entries(mcpServers).filter(
    ([name, server]) => !name.includes(".") && server !== null && typeof server === "object",
  );
  return {
    stdio: entries
      .filter(([, server]) => typeof Reflect.get(server, "command") === "string")
      .map(([name]) => name),
    browsers: new Map(
      entries
        .filter(([, server]) => isBrowserMcpServer(server))
        .map(([name, server]) => [
          name,
          Reflect.get(server, "startup_timeout_sec") ??
            (Reflect.get(server, "startup_timeout_ms") / 1000 || undefined),
        ]),
    ),
    all: entries.map(([name]) => name),
    defaultCompactLimit,
  };
}

function codexThreadRuntimeParams(input: {
  readonly threadId: ThreadId | null;
  readonly mcpSession: McpProviderSession.McpProviderSessionConfig | undefined;
  readonly mcpServerNames?: CodexMcpServerNames;
  readonly modelSelection?: { readonly model: string };
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy;
  readonly reasoningEffort?: string | undefined;
  readonly backgroundCompaction: boolean;
  readonly lateBackgroundCompaction: boolean;
  readonly mcpToolRefresh: boolean;
}): {
  readonly cwd?: string;
  readonly model?: string;
  readonly config: Readonly<Record<string, Schema.Json>>;
} {
  const { mcpSession, threadId } = input;
  const captain = McpProviderSession.isCaptainSession(mcpSession);
  const t3Server =
    mcpSession === undefined
      ? undefined
      : {
          url: mcpSession.endpoint,
          tool_timeout_sec: CODEX_T3_MCP_TOOL_TIMEOUT_SEC,
          http_headers: { Authorization: mcpSession.authorizationHeader },
          // Nothing else can approve a captain's calls: its turns never ask.
          ...(captain ? { default_tools_approval_mode: "approve" } : {}),
        };
  const tools = mcpSession?.tools ?? McpProviderSession.EMPTY_MCP_PROVIDER_SESSION_TOOLS;
  const mcpServerConfig: Record<string, Schema.Json> =
    t3Server === undefined
      ? {}
      : {
          // Override only T3's servers so launch-argument MCP servers survive;
          // the user's servers go in the same way, one key each.
          ...codexUserMcpServers(tools.servers, threadId, input.mcpServerNames),
          [`mcp_servers.${CODEX_T3_MCP_SERVER}`]: {
            ...t3Server,
            disabled_tools: CODEX_DIRECT_ONLY_T3_TOOLS,
          },
          // Code Mode runs a blocking wait or delegate wait as a nested call, and the model
          // keeps polling it. A second, direct-only registration makes it a plain tool call.
          [`mcp_servers.${CODEX_T3_DIRECT_MCP_SERVER}`]: {
            ...t3Server,
            http_headers: {
              ...t3Server.http_headers,
              [McpProviderSession.MCP_DIRECT_TOOLS_HEADER]: "1",
            },
            enabled_tools: CODEX_DIRECT_ONLY_T3_TOOLS,
            omit_tools_from: ["code_mode", "deferred"],
          },
        };
  return {
    ...(input.runtimePolicy?.cwd == null ? {} : { cwd: input.runtimePolicy.cwd }),
    ...(input.modelSelection === undefined ? {} : { model: input.modelSelection.model }),
    config: {
      ...CODEX_THREAD_CONFIG,
      ...(captain ? CODEX_CAPTAIN_CONFIG : {}),
      ...(input.mcpToolRefresh ? CODEX_MCP_TOOL_REFRESH_CONFIG : {}),
      ...(!input.backgroundCompaction
        ? {}
        : input.lateBackgroundCompaction && input.mcpServerNames?.defaultCompactLimit === true
          ? CODEX_LATE_BACKGROUND_COMPACTION_CONFIG
          : CODEX_BACKGROUND_COMPACTION_CONFIG),
      ...(input.reasoningEffort === undefined
        ? {}
        : { model_reasoning_effort: input.reasoningEffort }),
      // One app-server serves many threads, so the id goes in per-thread shell config, not its env.
      ...(threadId === null
        ? {}
        : {
            [`shell_environment_policy.set.${PortScanner.AGENT_THREAD_ENV}`]: threadId,
            // The workspace's own variables, such as the GitHub login for its repository. Protocol
            // logging redacts keys that end in a secret's name, as `GH_TOKEN` does.
            ...Object.fromEntries(
              Object.entries(ProviderAdapter.runtimePolicyEnvironment(input.runtimePolicy)).map(
                ([name, value]) => [`shell_environment_policy.set.${name}`, value],
              ),
            ),
            // Codex starts the user's stdio MCP servers per thread, outside the shell policy.
            ...Object.fromEntries(
              (input.mcpServerNames?.stdio ?? [])
                // Codex can apply overlapping parent and child overrides in either order.
                .filter((name) => !Object.hasOwn(mcpServerConfig, `mcp_servers.${name}`))
                .flatMap((name) => [
                  input.mcpServerNames?.browsers?.has(name)
                    ? [
                        `mcp_servers.${name}.startup_timeout_sec`,
                        ownStartLimit(threadId, input.mcpServerNames.browsers.get(name)),
                      ]
                    : [`mcp_servers.${name}.env.${PortScanner.AGENT_THREAD_ENV}`, threadId],
                  // Codex gives each one a process group of its own; this tells its ports apart.
                  [`mcp_servers.${name}.env.${PortScanner.AGENT_MCP_SERVER_ENV}`, "1"],
                ]),
            ),
          }),
      ...mcpServerConfig,
      // A partial entry for a server Codex has no definition of fails the thread, so only the
      // names its config defines are switched off.
      ...Object.fromEntries(
        (captain ? (input.mcpServerNames?.all ?? []) : (tools.disabledAgentMcpServers ?? []))
          .filter(
            (name) =>
              (input.mcpServerNames?.all ?? []).includes(name) &&
              !Object.hasOwn(mcpServerConfig, `mcp_servers.${name}`),
          )
          .map((name) => [`mcp_servers.${name}.enabled`, false]),
      ),
      // Thread config is Codex's session-flags layer, which its skill rules
      // read alongside the user's config.toml; a later name rule wins.
      ...(tools.disabledSkills.length === 0
        ? {}
        : {
            skills: {
              config: tools.disabledSkills.map((name) => ({ name, enabled: false })),
            },
          }),
    },
  };
}

// What Codex passes on to a command server; it keeps the rest of its environment to itself.
// https://github.com/openai/codex/blob/main/codex-rs/rmcp-client/src/utils.rs
const CODEX_MCP_SERVER_VARIABLES =
  /^(?:HOME|LOGNAME|PATH|SHELL|USER|__CF_USER_TEXT_ENCODING|LANG|LC_ALL|TERM|TMPDIR|TZ|PATHEXT|COMSPEC|SYSTEMROOT|SYSTEMDRIVE|USERNAME|USERDOMAIN|USERPROFILE|HOMEDRIVE|HOMEPATH|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432|PROGRAMDATA|LOCALAPPDATA|APPDATA|TEMP|TMP|POWERSHELL|PWSH)$/i;
const codexMcpServerEnvironment = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(environment).filter(([name]) => CODEX_MCP_SERVER_VARIABLES.test(name)),
  );

/** The user's MCP servers as `mcp_servers.<name>` keys, which leave other servers alone. */
function codexUserMcpServers(
  servers: ReadonlyArray<ResolvedMcpServer>,
  threadId: ThreadId | null,
  codexServers: CodexMcpServerNames | undefined,
): Record<string, Schema.Json> {
  // Codex refuses a command and a URL merged under one name, so its own entry wins there.
  const mergeable = servers.filter(
    ({ name, transport }) =>
      !codexServers?.all.includes(name) ||
      codexServers.stdio.includes(name) === (transport.type === "stdio"),
  );
  return Object.fromEntries(
    mergeable.map((server) => [
      `mcp_servers.${server.name}`,
      server.transport.type === "stdio"
        ? {
            command: server.transport.command,
            args: [...server.transport.args],
            env: {
              ...mcpServerVariableRecord(server.transport.env),
              ...(threadId === null
                ? {}
                : {
                    ...(isBrowserMcpServer(server.transport) && !server.eager
                      ? {}
                      : { [PortScanner.AGENT_THREAD_ENV]: threadId }),
                    [PortScanner.AGENT_MCP_SERVER_ENV]: "1",
                  }),
            },
            ...(threadId !== null && isBrowserMcpServer(server.transport) && !server.eager
              ? { startup_timeout_sec: ownStartLimit(threadId) }
              : {}),
          }
        : {
            url: server.transport.url,
            http_headers: mcpServerVariableRecord(server.transport.headers),
            ...(server.transport.oauth === undefined
              ? {}
              : {
                  oauth: {
                    client_id: server.transport.oauth.clientId,
                    ...(server.transport.oauth.clientSecret?.value
                      ? { client_secret: server.transport.oauth.clientSecret.value }
                      : {}),
                  },
                }),
          },
    ]),
  );
}

const decodeCodexResumeMetadata = Schema.decodeUnknownEffect(
  Schema.Struct({ thread: Schema.Struct({ id: Schema.String, updatedAt: Schema.Number }) }),
);

const CodexChildSelection = Schema.Struct({
  thread: Schema.Struct({ id: Schema.String }),
  model: Schema.NullOr(Schema.String),
  reasoningEffort: Schema.optional(Schema.NullOr(Schema.String)),
  serviceTier: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeCodexChildModel = Schema.decodeUnknownEffect(CodexChildSelection);

const decodeCodexChildThread = Schema.decodeUnknownEffect(
  Schema.Struct({
    thread: Schema.Struct({
      id: Schema.String,
      model: Schema.optional(Schema.NullOr(Schema.String)),
      reasoningEffort: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  }),
);

// Without a deadline the spawner waits indefinitely for a process that ignores SIGTERM.
const CODEX_APP_SERVER_FORCE_KILL_AFTER = "2 seconds";

export const makeCodexAppServerSpawnCommand = Effect.fn(
  "CodexAdapter.makeCodexAppServerSpawnCommand",
)(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly threadId?: string | undefined;
}) {
  const launch = yield* (yield* AgentScope).wrap({
    command: input.command,
    args: input.args,
    name: "codex",
    threadId: input.threadId,
    env: input.env,
    shared: true,
  });
  const spawnCommand = yield* resolveSpawnCommand(launch.command, launch.args, {
    ...(input.env === undefined ? {} : { env: input.env }),
    ...(input.extendEnv === undefined ? {} : { extendEnv: input.extendEnv }),
  });
  const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    ...(input.env === undefined ? {} : { env: input.env }),
    ...(input.extendEnv === undefined ? {} : { extendEnv: input.extendEnv }),
    shell: spawnCommand.shell,
    forceKillAfter: CODEX_APP_SERVER_FORCE_KILL_AFTER,
  });
  return { command, unit: launch.unit };
});

function readCodexProtocolPath(value: unknown, ...path: ReadonlyArray<string>): unknown {
  let current = value;
  for (const key of path) {
    if (current === null || typeof current !== "object") return undefined;
    current = Reflect.get(current, key);
  }
  return current;
}

/** Codex sets this on every command it starts, to that command's item id. */
const CODEX_COMMAND_ITEM_ENV = "CODEX_TOOL_CALL_ID";
const CODEX_THREAD_ENV_CONFIG_KEY = `shell_environment_policy.set.${PortScanner.AGENT_THREAD_ENV}`;

/**
 * One app-server serves every Codex thread on an instance, so each frame is routed to the
 * T3 thread it belongs to. Frames tied to no thread, such as `initialize`, go to the global log.
 */
function makeCodexProtocolThreadRouter() {
  const threadIdsByNativeId = new Map<string, ThreadId>();
  const threadIdsByRequest = new Map<string, ThreadId>();
  return (direction: "incoming" | "outgoing", frame: unknown): ThreadId | null => {
    const id = readCodexProtocolPath(frame, "id");
    const method = readCodexProtocolPath(frame, "method");
    const isRequest = typeof method === "string";
    const requestKey =
      typeof id === "string" || typeof id === "number"
        ? `${isRequest === (direction === "outgoing") ? "client" : "server"}:${id}`
        : undefined;
    if (!isRequest) {
      if (requestKey === undefined) return null;
      const threadId = threadIdsByRequest.get(requestKey);
      threadIdsByRequest.delete(requestKey);
      const nativeThreadId = readCodexProtocolPath(frame, "result", "thread", "id");
      if (threadId !== undefined && typeof nativeThreadId === "string") {
        threadIdsByNativeId.set(nativeThreadId, threadId);
      }
      return threadId ?? null;
    }

    const params = readCodexProtocolPath(frame, "params");
    const configuredThreadId = readCodexProtocolPath(params, "config", CODEX_THREAD_ENV_CONFIG_KEY);
    const nativeThreadId =
      readCodexProtocolPath(params, "threadId") ?? readCodexProtocolPath(params, "thread", "id");
    let threadId =
      typeof configuredThreadId === "string"
        ? ThreadId.make(configuredThreadId)
        : typeof nativeThreadId === "string"
          ? threadIdsByNativeId.get(nativeThreadId)
          : undefined;
    if (threadId === undefined && typeof nativeThreadId === "string") {
      const parentNativeThreadId = readCodexProtocolPath(
        params,
        "thread",
        "source",
        "subAgent",
        "thread_spawn",
        "parent_thread_id",
      );
      threadId =
        typeof parentNativeThreadId === "string"
          ? threadIdsByNativeId.get(parentNativeThreadId)
          : undefined;
      if (threadId !== undefined) threadIdsByNativeId.set(nativeThreadId, threadId);
    }
    if (threadId !== undefined && requestKey !== undefined) {
      threadIdsByRequest.set(requestKey, threadId);
    }
    return threadId ?? null;
  };
}

export function makeCodexAppServerProtocolLogger(input: {
  readonly nativeEventLogger: ProviderEventLoggers.EventNdjsonLogger | undefined;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
}): CodexClient.CodexAppServerClientOptions["logger"] | undefined {
  const { nativeEventLogger } = input;
  if (nativeEventLogger === undefined) {
    return undefined;
  }

  const routeThread = makeCodexProtocolThreadRouter();
  return (event) => {
    if (!shouldPersistProviderEvent("native", event)) return Effect.void;
    const threadId = event.stage === "decoded" ? routeThread(event.direction, event.payload) : null;
    return nativeEventLogger
      .write(
        {
          provider: CODEX_PROVIDER,
          protocol: "codex.app-server",
          kind: "protocol",
          providerSessionId: input.providerSessionId,
          event: redactCodexProtocolValue(boundProviderEventForLogging(event)),
        },
        threadId,
      )
      .pipe(Effect.ignore);
  };
}

function redactCodexProtocolValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(redactCodexProtocolValue);
  }
  if (value === null || typeof value !== "object") {
    if (typeof value !== "string") {
      return value;
    }
    if (/^Bearer\s+/i.test(value)) {
      return "[REDACTED]";
    }
    const trimmed = value.trim();
    if (!(
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    )) {
      return value;
    }
    try {
      return Function.pipe(
        JSON.parse(trimmed) as unknown,
        boundProviderEventForLogging,
        redactCodexProtocolValue,
        JSON.stringify,
      );
    } catch {
      return value;
    }
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, nested]) => [
      key,
      isSensitiveCodexProtocolKey(key)
        ? "[REDACTED]"
        : isVariableMap(key, nested)
          ? Object.fromEntries(Object.keys(nested).map((name) => [name, "[REDACTED]"]))
          : redactCodexProtocolValue(nested),
    ]),
  );
}

// Any value in an MCP server's env or headers may be a secret, whatever its name.
function isVariableMap(key: string, value: unknown): value is Record<string, unknown> {
  return (
    (key === "env" || key === "http_headers") &&
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function isSensitiveCodexProtocolKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return (
    key === "openai/downloadUrl" ||
    normalized.endsWith("authorization") ||
    normalized.endsWith("apikey") ||
    normalized.endsWith("token") ||
    normalized.endsWith("password") ||
    normalized.endsWith("secret")
  );
}

/** The native Codex behind `pid`: a launcher becomes it or, like npm's, runs it as a child. */
const findCodexProgram = Effect.fn("CodexAdapter.findCodexProgram")(function* (
  pid: number,
  fileSystem: FileSystem.FileSystem,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) {
  const platform = yield* HostProcess.Platform;
  const programs: Array<string> = [];
  if (platform === "linux") {
    const children = yield* fileSystem
      .readFileString(`/proc/${pid}/task/${pid}/children`)
      .pipe(Effect.orElseSucceed(() => ""));
    for (const candidate of [pid, ...children.split(" ").filter(Boolean)]) {
      const link = yield* fileSystem
        .readLink(`/proc/${candidate}/exe`)
        .pipe(Effect.orElseSucceed(() => ""));
      programs.push(link);
    }
  } else if (platform === "darwin") {
    // Codex leads its own process group. `ps` can show a bare "codex" where lsof has the path.
    // The limit is for lsof, which closes every possible fd. The locale keeps non-ASCII paths readable.
    const files = yield* spawner
      .string(
        ChildProcess.make("/bin/sh", [
          "-c",
          'ulimit -n 256 2>/dev/null; LC_ALL=en_US.UTF-8 exec /usr/sbin/lsof "$@"',
          "lsof",
          "-nP",
          "-w",
          "-a",
          "-g",
          String(pid),
          "-d",
          "txt",
          "-Fn",
        ]),
      )
      .pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => ""),
      );
    for (const line of files.split("\n")) if (line.startsWith("n")) programs.push(line.slice(1));
  }
  const program = programs.find((path) =>
    /^\/(?:.*\/)?codex(?:-[^/]*)?(?: \(deleted\))?$/.test(path),
  );
  if (program === undefined) return undefined;
  return yield* fileSystem.realPath(program).pipe(Effect.orElseSucceed(() => program));
});

const watchCodexProgram = Effect.fn("CodexAdapter.watchCodexProgram")(function* (
  pid: number,
  fileSystem: FileSystem.FileSystem,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) {
  const program = yield* findCodexProgram(pid, fileSystem, spawner);
  if (program === undefined) return Effect.succeed(false);
  const identify = fileSystem.stat(program).pipe(
    Effect.map(
      ({ ino, size, mtime }) =>
        `${Option.getOrUndefined(ino)}:${size}:${Option.getOrUndefined(mtime)?.getTime()}`,
    ),
    Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound" ? "gone" : undefined)),
  );
  const launched = yield* identify;
  const onLinux = (yield* HostProcess.Platform) === "linux";
  // Linux marks a deleted program. Asked last, or `launched` could already be the new program.
  if (onLinux && (yield* findCodexProgram(pid, fileSystem, spawner))?.endsWith(" (deleted)")) {
    return Effect.succeed(true);
  }
  // A path missing without that mark is inside a container.
  if (launched === "gone") return Effect.succeed(!onLinux);
  return identify.pipe(
    Effect.map(
      (current) => current !== undefined && launched !== undefined && current !== launched,
    ),
  );
});

export const openCodexAppServerClient: (
  input: CodexAppServerClientOpenInput,
) => Effect.Effect<
  Effect.Success<ReturnType<CodexAppServerClientFactoryShape["open"]>>,
  ProviderAdapter.ProviderAdapterOpenSessionError,
  | Scope.Scope
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | PortScanner.PortDiscovery
  | ProviderEventLoggers.ProviderEventLoggers
> = Effect.fn("CodexAdapter.open")(function* (input: CodexAppServerClientOpenInput) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const { native: nativeEventLogger } = yield* ProviderEventLoggers.ProviderEventLoggers;
  const agentScope = yield* AgentScope;
  const portDiscovery = yield* PortScanner.PortDiscovery;
  const scope = yield* Scope.Scope;
  const environment = {
    ...codexAppServerEnvironment(input.environment),
    ...(input.settings.homePath ? { CODEX_HOME: input.settings.homePath } : {}),
  };
  const binaryPath = input.settings.binaryPath || "codex";
  const args = yield* resolveCodexAppServerArgs({
    binaryPath,
    launchArgs: resolveCodexLaunchArgs(input.settings.launchArgs, input.environment),
    cwd: yield* HostProcess.WorkingDirectory,
    environment,
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  const { command, unit } = yield* makeCodexAppServerSpawnCommand({
    command: binaryPath,
    args,
    env: environment,
    threadId: input.threadId,
  }).pipe(Effect.provideService(AgentScope, agentScope));
  // Finalizers run in reverse order: reap detached work after terminating the app-server.
  if (unit !== undefined) yield* Scope.addFinalizer(scope, agentScope.stop(unit));
  const handle = yield* spawner.spawn(command).pipe(
    Effect.provideService(Scope.Scope, scope),
    Effect.mapError(
      (cause) =>
        new ProviderAdapter.ProviderAdapterOpenSessionError({
          driver: CODEX_PROVIDER,
          providerSessionId: input.providerSessionId,
          cause,
        }),
    ),
  );
  yield* trackAgentProcess(agentScope, scope, handle.pid, "codex");
  if (unit !== undefined) yield* agentScope.hold(unit, handle.pid);
  // Its shells carry each thread's T3CODE_THREAD_ID, so port discovery reads listeners' threads.
  yield* Effect.acquireRelease(Effect.sync(portDiscovery.trackAgent), (release) =>
    Effect.sync(release),
  );
  const protocolLogger = makeCodexAppServerProtocolLogger({
    nativeEventLogger,
    providerSessionId: input.providerSessionId,
  });
  const clientOptions: CodexClient.CodexAppServerClientOptions =
    protocolLogger === undefined
      ? {}
      : {
          logIncoming: true,
          logOutgoing: true,
          logger: protocolLogger,
        };
  const context = yield* Layer.build(CodexClient.layerChildProcess(handle, clientOptions));
  const client = {
    ...(yield* Effect.service(CodexClient.CodexAppServerClient).pipe(Effect.provide(context))),
    watchProgram: watchCodexProgram(handle.pid, fileSystem, spawner),
  };
  const jobPids = agentScope.windowsJobPids;
  if (unit === undefined || jobPids === undefined) return client;
  return {
    ...client,
    windowsShellThreads: Effect.gen(function* () {
      const binding = yield* WindowsProcessEnvironment.NativeBinding;
      if (binding === null) return [];
      // MCP servers also inherit T3CODE_THREAD_ID. Codex stamps CODEX_THREAD_ID on its shells.
      const processes = WindowsProcessEnvironment.readNativeWindowsProcessEnvironments(
        binding,
        jobPids(unit),
        "CODEX_THREAD_ID",
      );
      if (!processes) return [];
      return [...processes.values()].flatMap(({ value }) => (value ? [value] : []));
    }),
  };
});

export const createCodexAdapter = Effect.fn("CodexAdapter.createCodexAdapter")(function* (
  {
    instanceId,
    environment,
    enabled,
    config,
    viewedIdlePolicy,
  }: ProviderAdapterDriverCreateInput<CodexSettings> &
    Pick<CodexAdapterOptions, "viewedIdlePolicy">,
  hooks: Pick<
    CodexAdapterOptions,
    | "onUsageLimits"
    | "usageLogin"
    | "resolveRuntime"
    | "compatibility"
    | "models"
    | "skillNamesByCwd"
  > = {},
) {
  const clientFactory = yield* CodexAppServerClientFactory;
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const hostEnvironment = yield* HostProcess.Environment;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const portDiscovery = yield* PortScanner.PortDiscovery;
  const serverConfig = yield* ServerConfig;
  const homeLayout = yield* resolveCodexHomeLayout(config);

  yield* materializeCodexShadowHome(homeLayout).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderAdapterDriverCreateError({
          driver: CODEX_DRIVER_KIND,
          instanceId,
          detail: "Failed to materialize the Codex shadow home.",
          cause,
        }),
    ),
  );

  const settings = {
    ...config,
    enabled,
    binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    homePath: homeLayout.effectiveHomePath ?? "",
    launchArgs: codexHomeLaunchArgs(yield* Path.Path, homeLayout, config.launchArgs),
  } satisfies CodexSettings;

  const mergedEnvironment = withCodexSqliteHome(
    homeLayout,
    yield* mergeProviderInstanceEnvironment(environment, hostEnvironment),
  );
  return yield* makeCodexAdapter({
    instanceId,
    settings,
    // Managed setup runs its private runtime, so only an existing Codex looks on the vendor PATH.
    environment:
      config.setupMode === "managed"
        ? mergedEnvironment
        : yield* withVendorCliInstallPath(mergedEnvironment),
    clientFactory,
    digest,
    fileSystem,
    idAllocator,
    serverConfig,
    sampleUsage: yield* CodexSampleUsage.CodexSampleUsage,
    continuationRequests,
    watchCommandStops: portDiscovery.watchAgentCommandStops,
    ...hooks,
    ...(viewedIdlePolicy ? { viewedIdlePolicy } : {}),
  });
}, Effect.provide(CodexSampleUsage.layer));

export interface CodexAdapterOptions {
  readonly sampleUsage: CodexSampleUsage.CodexSampleUsage["Service"];
  readonly viewedIdlePolicy?: () => ProviderAdapter.ViewedIdlePolicy;
  readonly instanceId: ProviderInstanceId;
  readonly settings: CodexSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly clientFactory: CodexAppServerClientFactoryShape;
  readonly onUsageLimits?: ManagedServerProvider["applyUsageLimits"];
  readonly usageLogin?: () => { readonly account: string };
  /** The provider's published models, read per turn for catalog defaults. */
  readonly models?: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  /** Enabled skills per workspace, shared with the driver's scan for the composer. */
  readonly skillNamesByCwd?: Map<string, ReadonlySet<string>>;
  readonly resolveRuntime?: Effect.Effect<CodexEffectiveRuntime, ProviderSetupError, Scope.Scope>;
  readonly compatibility?: (
    version: string,
  ) => Effect.Effect<ServerProviderCompatibilityAdvisory | undefined>;
  readonly digest: Digest.Digest["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly serverConfig: ServerConfig["Service"];
  /** Omitting this leaves late completions projection-only. */
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
  /** Omitting this reports a command the user stopped as one that finished by itself. */
  readonly watchCommandStops?: PortScanner.PortDiscovery["Service"]["watchAgentCommandStops"];
}

export const makeCodexAdapter = Effect.fn("makeCodexAdapter")(function* (
  adapterOptions: CodexAdapterOptions,
) {
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  // The elicitation handler shows T3 Code's own requests and passes on the person's answer to each.
  yield* mcpSessions.showsApprovalRequests(adapterOptions.instanceId);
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
  const { clientFactory, digest, fileSystem, idAllocator, serverConfig } = adapterOptions;
  const continuationRequests = adapterOptions.continuationRequests;
  const skillNamesByCwd = adapterOptions.skillNamesByCwd ?? new Map<string, ReadonlySet<string>>();
  // Lets promotion find a loaded thread's skills without I/O.
  const threadCwds = new Map<ProviderThreadId, string>();
  // A frozen app-server holds its threads' writer locks until it is force killed.
  const closingAppServers = new Set<Deferred.Deferred<void>>();
  return ProviderAdapter.ProviderAdapter.of({
    instanceId: adapterOptions.instanceId,
    driver: CODEX_PROVIDER,
    checksVersionAtHandshake: adapterOptions.compatibility !== undefined,
    requiresInstallationWhileRunning: true,
    viewedIdlePolicy: adapterOptions.viewedIdlePolicy ?? codexViewedIdlePolicy,
    getCapabilities: Effect.fn("CodexAdapter.getCapabilities")(function () {
      return Effect.succeed(CodexProviderCapabilities);
    }),
    planSelectionTransition: Effect.fn("CodexAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    needsOwnTurn: Effect.fn("CodexAdapter.needsOwnTurn")(function ({ text, providerThreadId }) {
      const skillNames = skillNamesByCwd.get(threadCwds.get(providerThreadId) ?? "");
      return Effect.succeed(skillNames !== undefined && steerInvokesCodexSkill(text, skillNames));
    }),
    openSession: Effect.fn("CodexAdapter.openSession")(
      function* (input) {
        const usageLogin = adapterOptions.usageLogin?.();
        const isUsageLoginCurrent = (retryLogin?: ServerProviderAuth) => {
          const current = adapterOptions.usageLogin?.();
          // A sibling can confirm a new login before this alias finishes probing.
          const confirmed =
            retryLogin?.email && retryLogin.workspaceId
              ? `${retryLogin.email}\0${retryLogin.workspaceId}`
              : undefined;
          if (confirmed && usageLogin?.account && usageLogin.account !== confirmed) return false;
          if (usageLogin === current) return true;
          if (!usageLogin?.account) return false;
          // During credential renewal a timed retry still belongs to the last
          // confirmed login. Never use that fallback for terminal or usage data.
          if (current?.account) return usageLogin.account === current.account;
          return usageLogin.account === confirmed;
        };
        const scope = yield* Scope.Scope;
        const resolvedRuntime =
          adapterOptions.resolveRuntime === undefined
            ? undefined
            : yield* adapterOptions.resolveRuntime.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterOpenSessionError({
                      driver: CODEX_PROVIDER,
                      providerSessionId: input.providerSessionId,
                      cause,
                    }),
                ),
              );
        const closed = yield* Deferred.make<void>();
        yield* Scope.addFinalizer(
          scope,
          Effect.suspend(() => {
            closingAppServers.delete(closed);
            return Deferred.succeed(closed, undefined);
          }),
        );
        const client = yield* clientFactory.open({
          instanceId: adapterOptions.instanceId,
          threadId: input.threadId,
          providerSessionId: input.providerSessionId,
          runtimePolicy: input.runtimePolicy,
          settings: resolvedRuntime?.config ?? adapterOptions.settings,
          environment: resolvedRuntime?.environment ?? adapterOptions.environment,
        });
        // Finalizers run in reverse order: this one before the app-server ends, `closed` after.
        yield* Scope.addFinalizer(
          scope,
          Effect.sync(() => closingAppServers.add(closed)),
        );
        const pluginSkillsReady = yield* makeCodexPluginSkillsReady(client);
        const backgroundCompactionEnabled = input.backgroundCompaction ?? Effect.succeed(false);
        const codexZone = codexTimeZone(resolvedRuntime?.environment ?? adapterOptions.environment);
        const additionalContextByThread = yield* Ref.make(
          new Map<string, NonNullable<CodexTurnStartParams["additionalContext"]>>(),
        );
        const threadsAwaitingContextRestore = yield* Ref.make(new Set<string>());
        // Codex 0.171 began keeping additionalContext in the compacted history; restoring it there duplicates it.
        let compactionKeepsAdditionalContext = false;
        let supportsRestartSteerReceipts = false;
        let supportsCompactionThreshold = false;
        let supportsMcpToolRefresh = false;
        // Older Codex drops client developer messages during compaction but only resends additionalContext
        // when it changes. Restore after turn/completed: items injected mid-turn make the turn sample again.
        const restoreAdditionalContext = Effect.fn("CodexAdapter.restoreAdditionalContext")(
          function* (threadId: string) {
            const context = (yield* Ref.get(additionalContextByThread)).get(threadId);
            if (!context) return;
            yield* client.request("thread/inject_items", {
              threadId,
              items: Object.entries(context).map(([key, entry]) =>
                entry.kind === "untrusted"
                  ? {
                      type: "message",
                      role: "user",
                      content: [
                        {
                          type: "input_text",
                          text: `<external_${key}>${entry.value}</external_${key}>`,
                        },
                      ],
                    }
                  : {
                      type: "message",
                      role: "developer",
                      content: [{ type: "input_text", text: `<${key}>${entry.value}</${key}>` }],
                    },
              ),
            });
          },
          Effect.timeout("10 seconds"),
          Effect.catch((cause) =>
            Effect.logWarning("Failed to restore Codex additional context after compaction.", {
              cause,
            }),
          ),
        );
        const events = yield* Queue.unbounded<
          ProviderAdapter.ProviderAdapterEvent,
          ProviderAdapter.ProviderAdapterEventStreamError
        >();
        const initialized = yield* Ref.make(false);
        // After a timeout the session is retiring; waiters must not re-send to the hung app-server.
        const initializeTimeout = yield* Ref.make<
          ProviderAdapter.ProviderAdapterEventStreamError | undefined
        >(undefined);
        // Codex rejects a second initialize on the shared app-server.
        const initializePermit = yield* Semaphore.make(1);
        let programReplaced = Effect.succeed(false);
        const ensureInitialized = initializePermit.withPermit(
          Effect.gen(function* () {
            const alreadyInitialized = yield* Ref.get(initialized);
            if (alreadyInitialized) {
              return;
            }
            const timedOut = yield* Ref.get(initializeTimeout);
            if (timedOut !== undefined) return yield* timedOut;

            const userAgent = yield* client
              .request("initialize", {
                clientInfo: buildCodexInitializeParams().clientInfo,
                capabilities: CODEX_CLIENT_CAPABILITIES,
              })
              .pipe(
                Effect.map((response) => response.userAgent),
                Effect.catchTags({
                  // Interruption can leave Codex initialized before the local flag is set.
                  CodexAppServerRequestError: (error) =>
                    error.code === -32600 && error.errorMessage === "Already initialized"
                      ? Effect.succeed(null)
                      : Effect.fail(error),
                }),
                // A hung app-server never answers, and every thread on this shared
                // session waits behind the permit. Failing the event stream retires
                // the session, so the next turn spawns a fresh app-server.
                Effect.timeoutOrElse({
                  duration: CODEX_INITIALIZE_TIMEOUT,
                  orElse: () => {
                    const error = new ProviderAdapter.ProviderAdapterEventStreamError({
                      driver: CODEX_PROVIDER,
                      providerSessionId: input.providerSessionId,
                      cause: `Codex app-server did not answer initialize within ${CODEX_INITIALIZE_TIMEOUT}.`,
                    });
                    return Ref.set(initializeTimeout, error).pipe(
                      Effect.andThen(Queue.fail(events, error)),
                      Effect.andThen(Effect.fail(error)),
                    );
                  },
                }),
              );
            const version = userAgent && /\/(\S+)/u.exec(userAgent)?.[1];
            const parsedVersion = version ? parseSemver(version) : null;
            if (parsedVersion) {
              compactionKeepsAdditionalContext =
                parsedVersion.major > 0 || parsedVersion.minor >= 171;
              supportsRestartSteerReceipts = parsedVersion.major > 0 || parsedVersion.minor >= 166;
              // The first 0.163 prereleases still take only a boolean.
              supportsCompactionThreshold =
                parsedVersion.major > 0 ||
                parsedVersion.minor > 163 ||
                (parsedVersion.minor === 163 && parsedVersion.prerelease.length === 0);
              // Older Codex warns about the unknown feature, or fails the thread under --strict-config.
              supportsMcpToolRefresh =
                parsedVersion.major > 0 ||
                parsedVersion.minor > 164 ||
                (parsedVersion.minor === 164 && parsedVersion.prerelease.length === 0);
            }
            const advisory =
              version && adapterOptions.compatibility
                ? yield* adapterOptions.compatibility(version)
                : undefined;
            const refused =
              version &&
              brokenRuntimeError({
                instanceId: adapterOptions.instanceId,
                name: "Codex",
                version,
                advisory,
              });
            if (refused) return yield* refused;
            yield* client.notify("initialized", undefined);
            // Nothing waits for this lookup. Until it ends, the program counts as not replaced.
            if (client.watchProgram !== undefined) {
              yield* client.watchProgram.pipe(
                Effect.map((check) => {
                  programReplaced = check;
                }),
                Effect.forkIn(scope),
              );
            }
            yield* Ref.set(initialized, true);
          }),
        );
        // A failed open is discarded, so the next turn spawns the updated binary.
        if (adapterOptions.compatibility !== undefined) yield* ensureInitialized;
        // Failing the event stream makes the session manager release this app-server.
        // Queue.fail lets readers take items already buffered before they see the failure.
        // Buffered events drain before the session manager drops this runtime; refuse work meanwhile.
        let retired = false;
        const retireAppServer = (cause: unknown) =>
          Effect.suspend(() => {
            retired = true;
            return Queue.fail(
              events,
              new ProviderAdapter.ProviderAdapterEventStreamError({
                driver: CODEX_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
            );
          });
        const rejectIfRetired = Effect.suspend(() =>
          retired ? Effect.fail(new CodexAppServerRetiredError()) : Effect.void,
        );
        yield* client.awaitTermination.pipe(Effect.catch(retireAppServer), Effect.forkScoped);
        // The outcome of an unanswered request is unknown, so it fails rather than retries.
        const withAppServerDeadline =
          (method: string) =>
          <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            effect.pipe(
              Effect.timeoutOrElse({
                duration: CODEX_APP_SERVER_REQUEST_DEADLINE,
                orElse: () => {
                  const error = new CodexAppServerUnresponsiveError({ method });
                  return retireAppServer(error).pipe(Effect.andThen(Effect.fail(error)));
                },
              }),
            );
        // Read per thread: a workspace's project config can add its own servers.
        const readMcpServerNames = (cwd: string | null | undefined) =>
          ensureInitialized.pipe(
            Effect.andThen(
              client.request("config/read", {
                ...(cwd == null ? {} : { cwd }),
                includeLayers: false,
              }),
            ),
            Effect.map((response) => codexMcpServerNames(response.config)),
            Effect.catch(() =>
              Effect.logDebug("Codex config read failed.").pipe(
                Effect.as(NO_CODEX_MCP_SERVER_NAMES),
              ),
            ),
            withAppServerDeadline("config/read"),
          );
        // An administrator can allow servers by command, which Codex sees only if it starts them.
        const unmanaged = yield* Effect.cached(
          ensureInitialized.pipe(
            Effect.andThen(client.request("configRequirements/read", undefined)),
            Effect.map(({ requirements }) => requirements == null),
            Effect.timeout("5 seconds"),
            Effect.orElseSucceed(() => false),
          ),
        );
        /** The session as Codex gets it. Only what builds a thread's config needs this one. */
        const readThreadMcpSession = Effect.fnUntraced(function* (
          threadId: ThreadId | null,
          cwd: string | null | undefined,
          codexServers: CodexMcpServerNames,
        ) {
          if (threadId === null) return undefined;
          const session = yield* mcpSessions.read(threadId);
          // Codex merges our entry into its own of that name, and one with both a command and a URL
          // fails the thread. Without its config, any name could clash.
          const clashes = (name: string) =>
            codexServers === NO_CODEX_MCP_SERVER_NAMES || codexServers.all.includes(name);
          const servers = session?.tools?.servers.map((server) =>
            clashes(server.name) ? { ...server, eager: true } : server,
          );
          const hasCommands = servers?.some(
            ({ transport, eager }) => transport.type === "stdio" && !eager,
          );
          if (!session?.tools || !servers || !session.relayCommands || !hasCommands) return session;
          if (!(yield* unmanaged)) return session;
          const relayed = { ...session, tools: { ...session.tools, servers } };
          return yield* McpProviderSession.withCommandsOnFirstUse(relayed, {
            agent: "codex",
            cwd: cwd ?? process.cwd(),
            environment: codexMcpServerEnvironment(adapterOptions.environment),
          });
        });
        const waitForMentionedPlugin = (text: string) =>
          text.includes(":") &&
          text.matchAll(SKILL_MENTION_PATTERN).some((match) => match[2]?.includes(":"))
            ? pluginSkillsReady
            : Effect.void;
        const readSkillNames = Effect.fn("CodexAdapter.readSkillNames")(
          function* (cwd: string | null, text: string) {
            yield* waitForMentionedPlugin(text);
            const response = yield* client
              .request("skills/list", { cwds: cwd === null ? [] : [cwd] })
              .pipe(Effect.timeout("5 seconds"));
            const skillNames = enabledSkillNames(response.data.flatMap((entry) => entry.skills));
            if (cwd !== null) skillNamesByCwd.set(cwd, skillNames);
            return skillNames;
          },
          // A lookup that fails must not lose the steer.
          Effect.catch(() =>
            Effect.logDebug("Codex skills read failed.").pipe(Effect.as(new Set<string>())),
          ),
        );
        const now = yield* DateTime.now;
        const session = providerSession({
          providerSessionId: input.providerSessionId,
          providerInstanceId: adapterOptions.instanceId,
          cwd: input.runtimePolicy.cwd,
          model: input.modelSelection.model,
          now,
        });
        const rateLimitSnapshot = yield* Ref.make<CodexRateLimitSnapshot | undefined>(undefined);
        const limitedTurnItems = yield* Ref.make(
          new Map<ProviderThreadId, Extract<OrchestrationV2TurnItem, { type: "error" }>>(),
        );
        const activeTurns = yield* Ref.make(new Map<string, ActiveCodexTurnContext>());
        // Codex reports MCP startup on thread start, usually before the turn context exists.
        const pendingMcpStartup = new Map<string, Map<string, boolean | null>>();
        // By native thread. An ended load stays until the next one, so late reports find it ended.
        const mcpStartupLoads = new Map<string, McpProviderSessions.StartupLoad>();
        /** The new load, or undefined when the thread already has a live one. */
        const beginMcpStartupLoad = (nativeThreadId: string) => {
          if (mcpStartupLoads.get(nativeThreadId)?.ended === false) return undefined;
          const load: McpProviderSessions.StartupLoad = { ended: false };
          mcpStartupLoads.set(nativeThreadId, load);
          return load;
        };
        const endMcpStartupLoad = (nativeThreadId: string) => {
          pendingMcpStartup.delete(nativeThreadId);
          const load = mcpStartupLoads.get(nativeThreadId);
          if (load !== undefined) load.ended = true;
        };
        // By server name: the shared app-server signs a server in for every thread at once.
        const mcpSignIns = new Map<string, CodexMcpSignIn>();
        const turnTokenUsageByThread = new Map<string, CodexTurnTokenUsageState>();
        const usageStateForThread = (nativeThreadId: string) => {
          let state = turnTokenUsageByThread.get(nativeThreadId);
          if (!state) {
            state = makeCodexTurnTokenUsageState();
            turnTokenUsageByThread.set(nativeThreadId, state);
          }
          return state;
        };
        const beginTurnTokenUsage = (context: ActiveCodexTurnContext) => {
          const nativeThreadId = context.providerThread.nativeThreadRef?.nativeId;
          if (!nativeThreadId) return;
          const state = usageStateForThread(nativeThreadId);
          if (state.activeTurnId !== context.nativeTurnId) {
            state.byTurnId.clear();
            state.activeTurnId = context.nativeTurnId;
            getCodexTurnAccumulator(state, context.nativeTurnId);
          }
        };
        const markSubagentUsage = (context: ActiveCodexTurnContext) => {
          const nativeThreadId = context.providerThread.nativeThreadRef?.nativeId;
          if (!nativeThreadId) return;
          getCodexTurnAccumulator(
            usageStateForThread(nativeThreadId),
            context.nativeTurnId,
          ).hasSubagents = true;
        };
        const pendingRootTurns = yield* Ref.make(
          new Map<
            string,
            {
              readonly turnInput: ProviderAdapter.ProviderAdapterTurnInput;
              readonly hasPrompt?: boolean;
              readonly startSent?: boolean;
            }
          >(),
        );
        const turnWaiters = yield* Ref.make(new Map<string, Deferred.Deferred<void, never>>());
        // Outlasts the caller's timeout, which keeps the turn open. A failure would end it here while
        // Codex still runs it.
        const requestTurnInterrupt = (params: CodexSchema.V2TurnInterruptParams) =>
          client.request("turn/interrupt", params).pipe(
            Effect.retry({
              while: isCodexOverloadedError,
              schedule: Schedule.spaced("1 second"),
              times: 30,
            }),
          );
        const subagentThreads = yield* Ref.make(new Map<string, CodexSubagentThreadContext>());
        const subagentSelections = new Map<string, Omit<ModelSelection, "instanceId">>();
        // A reroute names one turn; until new settings arrive, the thread's model is unknown.
        const reroutedTurnModels = new Map<string, string>();
        const reroutedThreads = new Set<string>();
        const reportedTurnModel = (nativeThreadId: string, nativeTurnId: string) => {
          const rerouted = reroutedTurnModels.get(nativeTurnId);
          reroutedTurnModels.delete(nativeTurnId);
          if (rerouted !== undefined) return rerouted;
          return reroutedThreads.has(nativeThreadId)
            ? undefined
            : subagentSelections.get(nativeThreadId)?.model;
        };
        const pendingSubagentTurns = yield* Ref.make(
          new Map<string, ReadonlyArray<PendingCodexSubagentTurnStarted>>(),
        );
        // Children messaged on a session that did not start them; most never run another turn.
        const messagedSubagents = new Map<
          string,
          { readonly context: ActiveCodexTurnContext; readonly item: CodexSubAgentActivityItem }
        >();
        const nextProviderTurnOrdinals = yield* Ref.make(new Map<string, number>());
        const providerRetries = yield* Ref.make(
          new Map<ProviderTurnId, ActiveCodexProviderRetry>(),
        );
        const planIds = yield* Ref.make(new Map<string, OrchestrationV2PlanArtifact["id"]>());
        const pendingRuntimeRequests = yield* Ref.make(
          new Map<string, PendingCodexRuntimeRequest>(),
        );
        /** Completed by thread/closed after this connection unsubscribes from the native thread. */
        const threadClosings = new Map<string, Deferred.Deferred<void>>();
        // Codex keeps a loaded thread's config overrides across an in-place thread/resume, and
        // fails every turn once one names a stdio MCP server the config no longer defines.
        const loadedConfig = new Map<
          string,
          {
            servers: ReadonlySet<string>;
            backgroundCompaction: boolean;
            hasT3Mcp: boolean;
            captain: boolean;
            toolsFingerprint: string;
            loadId: string;
          }
        >();
        // Codex answers thread/archive for an archived thread with "no rollout found".
        const archivedThreads = new Set<string>();
        // Codex allocates the native ID after start/fork, too late to put it in the environment.
        let loadSequence = 0;
        const withListenerOwner = (
          params: ReturnType<typeof codexThreadRuntimeParams>,
          loadId: string,
        ) => ({
          ...params,
          config: {
            ...params.config,
            [`shell_environment_policy.set.${LISTENER_OWNER_ENV}`]: listenerOwner(
              input.providerSessionId,
              loadId,
            ),
          },
        });
        const recordLoad = (
          id: string,
          names: CodexMcpServerNames,
          backgroundCompaction: boolean,
          mcpSession: McpProviderSession.McpProviderSessionConfig | undefined,
          loadId: string,
        ) => {
          beginMcpStartupLoad(id);
          const previous = loadedConfig.get(id);
          loadedConfig.set(id, {
            servers: new Set([...(previous?.servers ?? []), ...names.all]),
            // An in-place resume cannot change async compaction.
            backgroundCompaction: previous?.backgroundCompaction ?? backgroundCompaction,
            hasT3Mcp: previous?.hasT3Mcp ?? mcpSession !== undefined,
            captain: previous?.captain ?? McpProviderSession.isCaptainSession(mcpSession),
            toolsFingerprint: previous?.toolsFingerprint ?? mcpSession?.tools?.fingerprint ?? "",
            // An in-place resume keeps the environment its shells already have.
            loadId: previous?.loadId ?? loadId,
          });
        };
        /** Codex acceptForSession covers only the exact command or patch, not future commands. */
        const sessionApprovals = new Map<
          string,
          { readonly runtimeMode: RuntimeMode; readonly kinds: Set<ProviderRequestKind> }
        >();
        // `codex resume` and the Codex app list the native name. A failed rename, including on a
        // Codex without thread/name/set, is forgotten so the next turn sends it again.
        const appliedThreadNames = new Map<string, string>();
        // thread/name/set waits for every in-flight thread/resume on the app-server, and Codex
        // queues the thread's later requests, like turn/start, behind it. It cannot be cancelled,
        // so a rename waits here until the last resume ends; the latest name per thread wins.
        let nativeResumesInFlight = 0;
        const deferredThreadNames = new Map<string, string>();
        const applyThreadName = Effect.fn("CodexAdapter.applyThreadName")(function* (
          threadId: string,
          name: string,
        ) {
          deferredThreadNames.delete(threadId);
          if (appliedThreadNames.get(threadId) === name) return;
          if (nativeResumesInFlight > 0) {
            appliedThreadNames.delete(threadId);
            deferredThreadNames.set(threadId, name);
            return;
          }
          const renamed = yield* client
            .request("thread/name/set", { threadId, name })
            .pipe(Effect.timeout("10 seconds"), Effect.isSuccess);
          if (renamed) appliedThreadNames.set(threadId, name);
          else appliedThreadNames.delete(threadId);
        });
        /** Bind answers to the request's approval set so mode changes invalidate late answers. */
        const endSessionApprovalsOnModeChange = (context: ActiveCodexTurnContext) => {
          const nativeThreadId = context.providerThread.nativeThreadRef?.nativeId;
          if (
            nativeThreadId != null &&
            sessionApprovals.get(nativeThreadId)?.runtimeMode !==
              context.input.runtimePolicy.runtimeMode
          ) {
            sessionApprovals.delete(nativeThreadId);
          }
        };
        const sessionAllowance = (
          nativeThreadId: string,
          context: ActiveCodexTurnContext,
        ): Set<ProviderRequestKind> => {
          const runtimeMode = context.input.runtimePolicy.runtimeMode;
          const allowed = sessionApprovals.get(nativeThreadId);
          if (allowed?.runtimeMode === runtimeMode) return allowed.kinds;
          if (allowed !== undefined) return new Set();
          const kinds = new Set<ProviderRequestKind>();
          sessionApprovals.set(nativeThreadId, { runtimeMode, kinds });
          return kinds;
        };
        /** Retain settled contexts while background commands run so late item events still project. */
        const settledTurns = yield* Ref.make(new Map<string, ActiveCodexTurnContext>());
        const runningCommandItemsByTurn = yield* Ref.make(
          new Map<string, Map<string, TrackedRunningCommandItem>>(),
        );
        const runningDynamicToolsByTurn = yield* Ref.make(
          new Map<string, Map<string, CodexDynamicToolItem>>(),
        );
        const interruptingNativeTurns = yield* Ref.make(new Set<string>());
        // Running commands the user is stopping outside a turn interrupt; their exit wakes nobody.
        const userStoppedCommandItemIds = yield* Ref.make(new Set<string>());
        if (adapterOptions.watchCommandStops !== undefined) {
          yield* adapterOptions.watchCommandStops({
            variable: CODEX_COMMAND_ITEM_ENV,
            onStop: Effect.fn("CodexAdapter.onCommandStop")(function* (itemId) {
              const running = yield* Ref.get(runningCommandItemsByTurn);
              if (![...running.values()].some((items) => items.has(itemId))) return;
              yield* Ref.update(userStoppedCommandItemIds, (current) =>
                new Set(current).add(itemId),
              );
            }),
            onStopAbandoned: (itemId) =>
              Ref.update(userStoppedCommandItemIds, (current) => {
                const updated = new Set(current);
                updated.delete(itemId);
                return updated;
              }),
          });
        }
        // Commands settled as cancelled, by turn, while their item/completed may still arrive.
        const unknownOutcomeCommandItemsByTurn = yield* Ref.make(new Map<string, Set<string>>());
        const terminalizedNonCompletedNativeTurns = yield* Ref.make(new Set<string>());
        // Keep the stream open until descendants settle to avoid stranding child projections.
        const deferredRootTerminals = yield* Ref.make(new Map<string, DeferredCodexRootTerminal>());
        const offeredContinuationItemsByTurn = yield* Ref.make(new Map<string, Set<string>>());
        const imageTurns = new Map<
          string,
          {
            readonly running: Map<
              string,
              {
                readonly revisedPrompt: string | null;
                readonly transparentBackground: boolean | null;
              }
            >;
            readonly saved: Map<string, string>;
            pending: boolean;
            answer?: { readonly id: string; readonly text: string; readonly interrupted?: boolean };
          }
        >();
        const imageTurn = (nativeTurnId: string) => {
          let state = imageTurns.get(nativeTurnId);
          if (state === undefined) {
            state = { running: new Map(), saved: new Map(), pending: false };
            imageTurns.set(nativeTurnId, state);
          }
          return state;
        };
        // Serialize native completion and interrupt timeout so only one publishes terminal events.
        const turnTerminalizationPermit = yield* Semaphore.make(1);
        const goalsByNativeThread = new Map<string, OrchestrationV2ProviderGoal | null>();
        const rootProviderThreads = new Map<string, OrchestrationV2ProviderThread>();
        yield* Scope.addFinalizer(
          scope,
          Effect.sync(() => {
            for (const thread of rootProviderThreads.values()) threadCwds.delete(thread.id);
            for (const load of mcpStartupLoads.values()) load.ended = true;
          }),
        );
        // Turn and resume inputs carry snapshots older than the roster published since.
        const publishedAwaitedRosters = new Map<
          string,
          ReadonlyArray<OrchestrationV2PendingBackgroundTask>
        >();
        // The run that read a non-empty roster stays open for it until it reads the clear.
        const rosterReaders = new Map<string, ActiveCodexTurnContext["projectionRunId"]>();
        // An interrupted or closed run stops reading whatever work it saw pending.
        const forgetRunReaders = (contexts: ReadonlyArray<ActiveCodexTurnContext>) => {
          for (const context of contexts) {
            const nativeThreadId = context.providerThread.nativeThreadRef?.nativeId;
            if (context.subagent === null && nativeThreadId != null)
              rosterReaders.delete(nativeThreadId);
          }
        };
        const setRootProviderThread = (
          nativeThreadId: string,
          providerThread: OrchestrationV2ProviderThread,
        ) => {
          const roster = publishedAwaitedRosters.get(nativeThreadId);
          rootProviderThreads.set(
            nativeThreadId,
            roster === undefined
              ? providerThread
              : { ...providerThread, pendingBackgroundTasks: roster },
          );
        };
        const goalHolds = new Map<string, CodexGoalHold>();
        const continuedRuns = new Map<ProviderTurnId, Array<ActiveCodexTurnContext>>();
        const turnContinuations = new Map<
          string,
          {
            readonly context: ActiveCodexTurnContext;
            readonly retry: ActiveCodexProviderRetry;
            readonly stop: Deferred.Deferred<never, ProviderAdapter.ProviderAdapterProtocolError>;
            readonly unloaded: Deferred.Deferred<
              never,
              ProviderAdapter.ProviderAdapterProtocolError
            >;
          }
        >();
        const goalActivations = new Map<
          string,
          { stopped: boolean; wakeObjective: string | undefined }
        >();
        // Held runs must not complete while Stop resolves its target.
        const goalStops = new Map<string, number>();
        // The projected goal records this pause across provider process restarts.
        const goalsPausedForWake = new Set<string>();
        // Threads loaded to continue a run a server restart cut off, until that run's turn starts.
        // Codex continues an active goal on load in a turn no run owns. T3 stops that turn and keeps
        // the goal active for the run's turn. Until Codex accepts the load, another writer can own
        // the thread, so a load that ends before then pauses the goal once such a turn shows up.
        const restartLoads = new Map<
          string,
          {
            readonly runId: ProviderAdapter.ProviderAdapterTurnInput["runId"];
            loaded: boolean;
            ended?: true;
          }
        >();
        // The turn no run owns on each thread, until Codex reports its end. Codex adds a turn start
        // to a turn that still runs, and it answers an interrupt before that turn ends.
        const orphanTurns = new Map<
          string,
          {
            /** Unset for a stopped compaction until Codex starts it. */
            nativeTurnId?: string;
            readonly ended: Deferred.Deferred<void>;
            onStart?: Effect.Effect<void>;
          }
        >();
        const endOrphanTurn = (nativeThreadId: string, nativeTurnId?: string) =>
          Effect.suspend(() => {
            const orphan = orphanTurns.get(nativeThreadId);
            if (orphan === undefined) return Effect.void;
            if (nativeTurnId !== undefined && orphan.nativeTurnId !== nativeTurnId) {
              return Effect.void;
            }
            orphanTurns.delete(nativeThreadId);
            return Effect.asVoid(Deferred.succeed(orphan.ended, undefined));
          });
        // A turn that never ends fails the start that waits: its prompt would join that turn. Only
        // that start fails, since the app-server still serves its other threads.
        const awaitOrphanTurn = Effect.fnUntraced(function* (nativeThreadId: string) {
          let orphan;
          while ((orphan = orphanTurns.get(nativeThreadId)) !== undefined) {
            const started = orphan.nativeTurnId !== undefined;
            const ended = yield* Deferred.await(orphan.ended).pipe(
              Effect.timeoutOption(
                started ? CODEX_APP_SERVER_REQUEST_DEADLINE : CODEX_STOPPED_COMPACTION_DEADLINE,
              ),
            );
            if (Option.isSome(ended) || started !== (orphan.nativeTurnId !== undefined)) continue;
            return yield* started
              ? toProtocolError(
                  `Codex did not report the end of the previous turn within ${CODEX_APP_SERVER_REQUEST_DEADLINE}; the new turn was not started.`,
                )
              : new CodexStoppedCompactionError();
          }
        });
        const recordNativeGoal = (
          nativeThreadId: string,
          goal: OrchestrationV2ProviderGoal | null,
          previous = rootProviderThreads.get(nativeThreadId)?.goal,
        ) => {
          const activation = goalActivations.get(nativeThreadId);
          if (
            activation !== undefined &&
            (goal === null ||
              goal.objective !== activation.wakeObjective ||
              goal.status === "active" ||
              goal.status === "complete")
          ) {
            activation.wakeObjective = undefined;
          }
          if (goal?.status !== "paused") {
            goalsPausedForWake.delete(nativeThreadId);
          } else if (
            !goalsByNativeThread.has(nativeThreadId) &&
            previous?.status === "paused" &&
            previous.resumeOnWake === true &&
            previous.objective === goal.objective
          ) {
            goalsPausedForWake.add(nativeThreadId);
          }
          goalsByNativeThread.set(nativeThreadId, goal);
        };
        const latestRunTurnId = (providerTurnId: ProviderTurnId) =>
          continuedRuns.get(providerTurnId)?.at(-1)?.providerTurnId ?? providerTurnId;
        const isContinuedRunDescendant = (
          candidate: ActiveCodexTurnContext,
          context: ActiveCodexTurnContext,
        ) =>
          (continuedRuns.get(context.providerTurnId) ?? [context]).some((ancestor) =>
            isDescendantCodexTurn(candidate, ancestor),
          );

        const emitProviderEvent = (event: ProviderAdapter.ProviderAdapterEvent) =>
          Queue.offer(events, event).pipe(Effect.asVoid);

        // Every Codex thread shares this session, so a phase names the one thread it describes.
        // Once a turn opens Codex may answer without its servers, so only a thread still
        // starting counts its MCP servers.
        const appThreadByNativeThread = new Map<string, ThreadId>();
        const startingMcpServers = new Map<string, Set<string>>();
        const resumingThreads = new Set<ThreadId>();
        let reportedStartupPhase:
          | { readonly phase: string; readonly threadId: ThreadId }
          | undefined;
        const currentStartupPhase = () => {
          const resuming = [...resumingThreads].at(-1);
          if (resuming !== undefined) return { phase: "resume", threadId: resuming };
          for (const nativeThreadId of [...startingMcpServers.keys()].reverse()) {
            const threadId = appThreadByNativeThread.get(nativeThreadId);
            if (threadId !== undefined) return { phase: "mcp", threadId };
          }
          return undefined;
        };
        const withStartupPhase = (record: OrchestrationV2ProviderSession) =>
          reportedStartupPhase === undefined
            ? record
            : {
                ...record,
                startupPhase: reportedStartupPhase.phase,
                startupPhaseThreadId: reportedStartupPhase.threadId,
              };
        const reportStartupPhase = Effect.fn("CodexAdapter.reportStartupPhase")(function* () {
          const next = currentStartupPhase();
          if (
            next?.phase === reportedStartupPhase?.phase &&
            next?.threadId === reportedStartupPhase?.threadId
          ) {
            return;
          }
          reportedStartupPhase = next;
          yield* emitProviderEvent({
            type: "provider_session.updated",
            driver: CODEX_PROVIDER,
            providerSession: withStartupPhase({ ...session, updatedAt: yield* DateTime.now }),
          });
        });
        const reportingResume = <A, E, R>(threadId: ThreadId, resume: Effect.Effect<A, E, R>) =>
          Effect.sync(() => {
            resumingThreads.add(threadId);
          }).pipe(
            Effect.andThen(reportStartupPhase()),
            Effect.andThen(resume),
            Effect.ensuring(
              Effect.suspend(() => {
                resumingThreads.delete(threadId);
                return reportStartupPhase();
              }),
            ),
          );

        const promptSuggestionsEnabled = input.promptSuggestions ?? Effect.succeed(false);
        // Best effort: older Codex lacks thread/sample, and a sample fails once the user sends again.
        // Delegated threads share this session but have no one typing, so they never sample.
        const samplePromptSuggestion = Effect.fn("CodexAdapter.samplePromptSuggestion")(
          function* (
            context: ActiveCodexTurnContext,
            nativeThreadId: string,
            nativeTurnId: string,
          ) {
            const source = promptSuggestionSource(context.input, context.lastRecordedSteer);
            if (!canSuggestPrompt(source) || !(yield* promptSuggestionsEnabled)) {
              return;
            }
            const response = yield* client.raw.request("thread/sample", {
              threadId: nativeThreadId,
              expectedTurnId: nativeTurnId,
              turnTrigger: "automation",
              prompt: promptSuggestionInstruction(source.appThread),
              effort: "low",
            });
            yield* adapterOptions.sampleUsage
              .record({
                instanceId: adapterOptions.instanceId,
                nativeThreadId,
                nativeTurnId,
                model: context.input.modelSelection.model,
                serviceTier:
                  context.appliedServiceTier ??
                  getCodexServiceTierOptionValue(context.input.modelSelection),
                response,
              })
              .pipe(
                Effect.catchTags({
                  CodexSampleUsageWriteError: (error) =>
                    Effect.logWarning("orchestration-v2.codex-sample-usage-write-failed", {
                      error,
                    }),
                }),
              );
            const suggestion = offerablePromptSuggestion(
              source,
              (yield* decodeCodexThreadSampleResponse(response)).text ?? "",
            );
            if (suggestion === null) return;
            yield* emitProviderEvent({
              type: "prompt_suggestion.updated",
              driver: CODEX_PROVIDER,
              threadId: context.projectionThreadId,
              runId: context.input.runId,
              text: suggestion,
            });
          },
          Effect.catchCause((cause) =>
            Effect.logDebug("orchestration-v2.codex-prompt-suggestion-failed", { cause }),
          ),
        );

        const emitImageWorkState =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (context: ActiveCodexTurnContext, pending: boolean) {
            const state = imageTurns.get(context.nativeTurnId);
            if (state === undefined || state.pending === pending) return;
            state.pending = pending;
            yield* emitProviderEvent({
              type: "background_work.updated",
              driver: CODEX_PROVIDER,
              providerTurnId: context.providerTurnId,
              pending,
            });
          });

        const clearImageWork = Effect.fn("CodexAdapter.clearImageWork")(function* (
          context: ActiveCodexTurnContext,
        ) {
          for (const [id, input] of imageTurns.get(context.nativeTurnId)?.running ?? []) {
            (context.cancelledImageItemIds ??= new Set()).add(id);
            yield* emitImageGenerationItem(
              context,
              {
                type: "imageGeneration",
                id,
                ...input,
                status: "cancelled",
                result: "",
              },
              true,
            );
          }
          // Ingestion re-reads retained work on this event, so the images must be gone first.
          imageTurns.get(context.nativeTurnId)?.running.clear();
          yield* emitImageWorkState(context, false);
          imageTurns.delete(context.nativeTurnId);
        });

        // Setting a goal passes through cleared and paused states; publish only the result.
        const goalUpdatesHeld = new Set<string>();
        const emitGoalUpdate = Effect.fnUntraced(function* (
          nativeThreadId: string,
          sessionScoped = false,
        ) {
          const providerThread = rootProviderThreads.get(nativeThreadId);
          if (
            providerThread === undefined ||
            !goalsByNativeThread.has(nativeThreadId) ||
            goalUpdatesHeld.has(nativeThreadId)
          ) {
            return;
          }
          const nativeGoal = goalsByNativeThread.get(nativeThreadId) ?? null;
          const goal =
            nativeGoal?.status === "paused" && goalsPausedForWake.has(nativeThreadId)
              ? { ...nativeGoal, resumeOnWake: true as const }
              : nativeGoal;
          if (providerGoalsEqual(providerThread.goal ?? null, goal)) return;
          const updated = { ...providerThread, goal, updatedAt: yield* DateTime.now };
          setRootProviderThread(nativeThreadId, updated);
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver: CODEX_PROVIDER,
            providerThread: updated,
            ...(sessionScoped ? { sessionScoped: true } : {}),
          });
        });

        const rememberRootProviderThread = Effect.fnUntraced(function* ({
          providerThread,
          runId,
        }: Pick<ProviderAdapter.ProviderAdapterTurnInput, "providerThread" | "runId">) {
          const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
          if (nativeThreadId == null) return;
          // A newer run takes the thread over, so the earlier reader can no longer store its roster.
          if (rosterReaders.get(nativeThreadId) !== runId) rosterReaders.delete(nativeThreadId);
          setRootProviderThread(nativeThreadId, providerThread);
          yield* emitGoalUpdate(nativeThreadId);
        });

        const reportMcpStartup = Effect.fn("CodexAdapter.reportMcpStartup")(function* (
          nativeThreadId: string,
        ) {
          const failures = pendingMcpStartup.get(nativeThreadId);
          if (failures === undefined) return;
          const root = rootProviderThreads.get(nativeThreadId);
          const threadId = root?.appThreadId ?? appThreadByNativeThread.get(nativeThreadId);
          if (threadId === undefined) return;
          pendingMcpStartup.delete(nativeThreadId);
          const load = mcpStartupLoads.get(nativeThreadId);
          for (const [name, needsAuth] of failures) {
            if (needsAuth === null) {
              yield* mcpSessions.reportStartup(threadId, adapterOptions.instanceId, name, null, {
                load,
              });
              continue;
            }
            const signIn = needsAuth || (yield* gatewaySignInRequired(threadId, name));
            const providerThreadId =
              root?.id ??
              idAllocator.derive.providerThread({ driver: CODEX_PROVIDER, nativeThreadId });
            yield* mcpSessions.reportStartup(
              threadId,
              adapterOptions.instanceId,
              name,
              {
                // Codex splits config override keys on every dot.
                canDisable: !name.includes("."),
                ...(signIn ? { signIn: { threadId, providerThreadId } } : {}),
              },
              {
                settings: yield* serverSettings.getSettings.pipe(
                  Effect.orElseSucceed(() => undefined),
                ),
                load,
              },
            );
          }
        });

        const releaseGoalUpdates = (nativeThreadId: string) =>
          Effect.suspend(() => {
            goalUpdatesHeld.delete(nativeThreadId);
            return emitGoalUpdate(nativeThreadId);
          });

        // Only new model output proves recovery; local item/completed can arrive during upstream retries.
        // Runs on every model output frame and is almost always a no-op; only a pending retry gets a span.
        const completeProviderRetry = Effect.fnUntraced(function* (
          context: ActiveCodexTurnContext,
          updatedAt: DateTime.Utc,
        ) {
          // A native goal follow-up can make progress after its retry row has closed.
          context.modelOutputSinceLateInterrupt ??= true;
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
          context.recoveredProviderRetries = (context.recoveredProviderRetries ?? 0) + 1;
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CODEX_PROVIDER,
            turnItem: codexRetryTurnItem(context, providerRetry, "completed", updatedAt),
          }).pipe(Effect.withSpan("CodexAdapter.completeProviderRetry"));
        });

        const registerRootTurn = Effect.fn("CodexAdapter.registerRootTurn")(function* (input: {
          readonly turnInput: ProviderAdapter.ProviderAdapterTurnInput;
          readonly hasPrompt?: boolean;
          readonly nativeTurnId: string;
          readonly startedAt: DateTime.Utc;
          readonly waitForNativeStart?: boolean;
        }) {
          const existing = (yield* Ref.get(activeTurns)).get(input.nativeTurnId);
          if (existing !== undefined) {
            return existing;
          }
          const openingNativeThreadId = input.turnInput.providerThread.nativeThreadRef?.nativeId;
          if (openingNativeThreadId != null && startingMcpServers.delete(openingNativeThreadId)) {
            yield* reportStartupPhase();
          }
          const providerTurnId = idAllocator.derive.providerTurn({
            driver: CODEX_PROVIDER,
            nativeTurnId: input.nativeTurnId,
          });
          const context: ActiveCodexTurnContext = {
            ...(input.waitForNativeStart ? { nativeStartReady: yield* Deferred.make<void>() } : {}),
            ...(input.hasPrompt ? { promptPending: true } : {}),
            input: input.turnInput,
            projectionAppThread: input.turnInput.appThread,
            projectionThreadId: input.turnInput.threadId,
            projectionRunId: input.turnInput.runId,
            nativeTurnId: input.nativeTurnId,
            providerThread: input.turnInput.providerThread,
            providerTurnId,
            providerTurnOrdinal: input.turnInput.providerTurnOrdinal,
            providerNodeId: input.turnInput.rootNodeId,
            providerNodeStartedAt: input.startedAt,
            itemParentNodeId: input.turnInput.rootNodeId,
            rootNodeId: input.turnInput.rootNodeId,
            subagent: null,
            startedAt: input.startedAt,
            itemPositions: new Map(),
            fileChangeKindsByItem: new Map(),
            messagePhases: new Map(),
            asyncMessageIds: new Set(),
            finalAnswerItemIds: new Set(),
            completedFinalAnswerTexts: new Set(),
            compactionStartUsage: new Map(),
            runningWebSearchItems: new Map(),
            runningFileChangeItems: new Map(),
          };
          const nativeThreadId = input.turnInput.providerThread.nativeThreadRef?.nativeId;
          const continuation =
            nativeThreadId == null ? undefined : turnContinuations.get(nativeThreadId);
          if (continuation !== undefined) {
            context.turnRetryAttempts = continuation.context.turnRetryAttempts ?? {};
            if (continuation.retry.nativeCode === "serverOverloaded") {
              if (continuation.context.promptPending === false) context.promptPending = false;
              if (continuation.context.modelOutputSinceLateInterrupt)
                context.modelOutputSinceLateInterrupt = true;
            }
            yield* Ref.update(providerRetries, (current) =>
              new Map(current).set(providerTurnId, continuation.retry),
            );
            const turns = continuedRuns.get(continuation.context.providerTurnId) ?? [
              continuation.context,
            ];
            turns.push(context);
            continuedRuns.set(continuation.context.providerTurnId, turns);
            continuedRuns.set(providerTurnId, turns);
          }
          yield* Ref.update(limitedTurnItems, (current) => {
            const next = new Map(current);
            next.delete(context.providerThread.id);
            return next;
          });
          beginTurnTokenUsage(context);
          endSessionApprovalsOnModeChange(context);
          yield* Ref.update(activeTurns, (current) => {
            const updated = new Map(current);
            updated.set(input.nativeTurnId, context);
            return updated;
          });
          if (nativeThreadId != null) {
            yield* Ref.update(pendingRootTurns, (current) => {
              if (current.get(nativeThreadId)?.turnInput !== input.turnInput) return current;
              const updated = new Map(current);
              updated.delete(nativeThreadId);
              return updated;
            });
          }
          if (continuation !== undefined && nativeThreadId != null) {
            turnContinuations.delete(nativeThreadId);
            if (continuation.context.turnRetryPending !== undefined) {
              yield* Deferred.succeed(continuation.context.turnRetryPending, context);
            }
          }
          yield* emitProviderEvent({
            type: "provider_turn.updated",
            driver: CODEX_PROVIDER,
            threadId: input.turnInput.threadId,
            providerTurn: {
              id: providerTurnId,
              providerThreadId: input.turnInput.providerThread.id,
              nodeId: input.turnInput.rootNodeId,
              runAttemptId: input.turnInput.attemptId,
              nativeTurnRef: {
                driver: CODEX_PROVIDER,
                nativeId: input.nativeTurnId,
                strength: "strong",
              },
              ordinal: input.turnInput.providerTurnOrdinal,
              status: "running",
              startedAt: input.startedAt,
              completedAt: null,
            },
          });
          if (continuation !== undefined) {
            yield* watchProviderRetry(context, continuation.retry);
          }
          yield* rememberRootProviderThread(input.turnInput);
          if (input.turnInput.runtimePolicy.cwd !== null) {
            threadCwds.set(input.turnInput.providerThread.id, input.turnInput.runtimePolicy.cwd);
          }
          if (nativeThreadId != null) yield* reportMcpStartup(nativeThreadId);
          return context;
        });

        const findActiveTurnByNativeThreadId =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (nativeThreadId: string) {
            const turns = Array.from((yield* Ref.get(activeTurns)).values());
            return turns.find(
              (context) => context.providerThread.nativeThreadRef?.nativeId === nativeThreadId,
            );
          });

        // Native events can arrive before their turn registers, so lookups retry briefly.
        const awaitRegisteredTurn = Effect.fnUntraced(function* (
          lookup: Effect.Effect<ActiveCodexTurnContext | undefined>,
          attemptsRemaining = 1_000,
        ): Effect.fn.Return<ActiveCodexTurnContext | undefined> {
          const context = yield* lookup;
          if (context !== undefined || attemptsRemaining <= 0) {
            return context;
          }
          yield* Effect.yieldNow;
          return yield* awaitRegisteredTurn(lookup, attemptsRemaining - 1);
        });

        // Streaming updates repeatedly await this context; avoid a span for each update.
        const awaitActiveTurn = (nativeTurnId: string) =>
          awaitRegisteredTurn(
            Ref.get(activeTurns).pipe(Effect.map((turns) => turns.get(nativeTurnId))),
          );

        const resolveItemEventContext =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (nativeTurnId: string) {
            const settled = (yield* Ref.get(settledTurns)).get(nativeTurnId);
            if (settled !== undefined) {
              return { context: settled, settled: true } as const;
            }
            const context = yield* awaitActiveTurn(nativeTurnId);
            return context === undefined ? undefined : ({ context, settled: false } as const);
          });

        const trackRunningCommandItem = (nativeTurnId: string, item: TrackedRunningCommandItem) =>
          Ref.update(runningCommandItemsByTurn, (current) => {
            const updated = new Map(current);
            const items = new Map(updated.get(nativeTurnId) ?? []);
            items.set(item.id, item);
            updated.set(nativeTurnId, items);
            return updated;
          });

        interface ToolCompletion {
          readonly node: OrchestrationV2ExecutionNode;
          readonly turnItem: OrchestrationV2TurnItem;
          readonly sessionScoped?: boolean;
        }
        // A run checks pending work as soon as its final event arrives, but the process
        // must stay alive through delivery. Late results can reuse a settled item's id.
        const undeliveredResults = new Set<OrchestrationV2TurnItem>();
        const queueToolCompletion = ({ node, turnItem, sessionScoped }: ToolCompletion) => {
          const rejected = Queue.offerAllUnsafe(events, [
            { type: "node.updated", driver: CODEX_PROVIDER, node },
            {
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem,
              ...(sessionScoped ? { sessionScoped: true } : {}),
            },
          ]);
          if (rejected.length === 0) undeliveredResults.add(turnItem);
        };

        /**
         * Commands the agent waits on go on their root provider thread's roster, as other
         * adapters list awaited work, so delegated tasks, Settle and restart recovery see them.
         */
        const publishAwaitedCommandRosters = Effect.fnUntraced(function* () {
          const contexts = new Map([
            ...(yield* Ref.get(settledTurns)),
            ...(yield* Ref.get(activeTurns)),
          ]);
          const rosters = new Map<string, Array<OrchestrationV2PendingBackgroundTask>>();
          for (const [nativeTurnId, items] of yield* Ref.get(runningCommandItemsByTurn)) {
            const context = contexts.get(nativeTurnId);
            const nativeThreadId = context?.providerThread.nativeThreadRef?.nativeId;
            if (context === undefined || context.subagent !== null || nativeThreadId == null)
              continue;
            for (const tracked of items.values()) {
              if (tracked.awaited !== true) continue;
              const description = tracked.command.trim();
              rosters.set(nativeThreadId, [
                ...(rosters.get(nativeThreadId) ?? []),
                {
                  taskId: tracked.id,
                  kind: "command",
                  command: tracked.command,
                  ...(description.length === 0 ? {} : { description }),
                  ...(context.projectionRunId === null ? {} : { runId: context.projectionRunId }),
                  awaited: true,
                  ...(tracked.needsUserAction ? { needsUserAction: true as const } : {}),
                },
              ]);
            }
          }
          const activeRunIds = new Map(
            [...(yield* Ref.get(activeTurns)).values()].flatMap((context) =>
              context.subagent === null
                ? [[context.providerThread.nativeThreadRef?.nativeId, context.projectionRunId]]
                : [],
            ),
          );
          for (const nativeThreadId of new Set([
            ...rosters.keys(),
            ...publishedAwaitedRosters.keys(),
          ])) {
            const providerThread = rootProviderThreads.get(nativeThreadId);
            if (providerThread === undefined) continue;
            const tasks = rosters.get(nativeThreadId) ?? [];
            const previous =
              publishedAwaitedRosters.get(nativeThreadId) ??
              providerThread.pendingBackgroundTasks ??
              [];
            if (
              previous.length === tasks.length &&
              previous.every(
                (task, index) =>
                  task.taskId === tasks[index]?.taskId &&
                  task.needsUserAction === tasks[index]?.needsUserAction,
              )
            )
              continue;
            const updated = {
              ...providerThread,
              pendingBackgroundTasks: tasks,
              updatedAt: yield* DateTime.now,
            };
            publishedAwaitedRosters.set(nativeThreadId, tasks);
            rootProviderThreads.set(nativeThreadId, updated);
            const reader = activeRunIds.get(nativeThreadId) ?? rosterReaders.get(nativeThreadId);
            if (reader !== undefined && tasks.length > 0) rosterReaders.set(nativeThreadId, reader);
            else rosterReaders.delete(nativeThreadId);
            yield* emitProviderEvent({
              type: "provider_thread.updated",
              driver: CODEX_PROVIDER,
              providerThread: updated,
              // With no run reading this stream, the session stores the roster itself.
              ...(reader === undefined ? { sessionScoped: true } : {}),
            });
          }
        });

        // Untraced: every finished command passes here, inside its item event's span.
        const clearRunningCommandItem = Effect.fnUntraced(function* (
          nativeTurnId: string,
          nativeItemId: string,
          completion?: ToolCompletion,
        ) {
          const { drained, awaited } = yield* Ref.modify(runningCommandItemsByTurn, (current) => {
            if (completion) queueToolCompletion(completion);
            const items = current.get(nativeTurnId);
            const item = items?.get(nativeItemId);
            if (items === undefined || item === undefined) {
              return [
                { drained: items === undefined || items.size === 0, awaited: false },
                current,
              ] as const;
            }
            const remaining = new Map(items);
            remaining.delete(nativeItemId);
            const updated = new Map(current);
            if (remaining.size === 0) {
              updated.delete(nativeTurnId);
            } else {
              updated.set(nativeTurnId, remaining);
            }
            return [
              { drained: remaining.size === 0, awaited: item.awaited === true },
              updated,
            ] as const;
          });
          if (awaited) yield* publishAwaitedCommandRosters();
          return drained;
        });

        interface PendingMcpCapture {
          readonly item: Extract<CodexDynamicToolItem, { readonly type: "mcpToolCall" }>;
          readonly fiber: Fiber.Fiber<void>;
        }
        const pendingMcpCaptures = yield* Ref.make(
          new Map<string, ReadonlyMap<string, PendingMcpCapture>>(),
        );
        const takePendingMcpCapture = (
          nativeTurnId: string,
          nativeItemId: string,
          completion?: ToolCompletion,
          clip?: Effect.Success<ReturnType<typeof buildAgentMessageArtifacts>>,
        ) =>
          Ref.modify(pendingMcpCaptures, (current) => {
            const captures = current.get(nativeTurnId);
            if (captures === undefined || !captures.has(nativeItemId)) {
              return [false, current] as const;
            }
            if (clip) {
              Queue.offerAllUnsafe(events, [
                { type: "node.updated", driver: CODEX_PROVIDER, node: clip.node },
                { type: "message.updated", driver: CODEX_PROVIDER, message: clip.message },
                { type: "turn_item.updated", driver: CODEX_PROVIDER, turnItem: clip.turnItem },
              ]);
            }
            if (completion) queueToolCompletion(completion);
            const remaining = new Map(captures);
            remaining.delete(nativeItemId);
            const updated = new Map(current);
            if (remaining.size === 0) updated.delete(nativeTurnId);
            else updated.set(nativeTurnId, remaining);
            return [true, updated] as const;
          });

        const trackRunningDynamicTool = (nativeTurnId: string, item: CodexDynamicToolItem) =>
          Ref.update(runningDynamicToolsByTurn, (current) => {
            const updated = new Map(current);
            const items = new Map(updated.get(nativeTurnId) ?? []);
            items.set(item.id, item);
            updated.set(nativeTurnId, items);
            return updated;
          });

        const clearRunningDynamicTool = (
          nativeTurnId: string,
          nativeItemId: string,
          completion?: ToolCompletion,
        ) =>
          Ref.update(runningDynamicToolsByTurn, (current) => {
            if (completion) queueToolCompletion(completion);
            const items = current.get(nativeTurnId);
            if (items === undefined || !items.has(nativeItemId)) {
              return current;
            }
            const remaining = new Map(items);
            remaining.delete(nativeItemId);
            const updated = new Map(current);
            if (remaining.size === 0) {
              updated.delete(nativeTurnId);
            } else {
              updated.set(nativeTurnId, remaining);
            }
            return updated;
          });

        const turnHasRetainedBackgroundWork =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (nativeTurnId: string) {
            const commands = (yield* Ref.get(runningCommandItemsByTurn)).get(nativeTurnId);
            if (commands !== undefined && commands.size > 0) {
              return true;
            }
            const tools = (yield* Ref.get(runningDynamicToolsByTurn)).get(nativeTurnId);
            if ((yield* Ref.get(pendingMcpCaptures)).has(nativeTurnId)) {
              return true;
            }
            const images = imageTurns.get(nativeTurnId);
            if (images !== undefined && (images.running.size > 0 || images.saved.size > 0)) {
              return true;
            }
            if (tools === undefined) {
              return false;
            }
            for (const item of tools.values()) {
              if (isPersistentCodexDynamicTool(item)) {
                return true;
              }
            }
            return false;
          });

        const releaseSettledTurnIfIdle =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (nativeTurnId: string) {
            if (yield* turnHasRetainedBackgroundWork(nativeTurnId)) {
              return;
            }
            // Not pending work, but a late item/completed still needs this context to route.
            if ((yield* Ref.get(unknownOutcomeCommandItemsByTurn)).has(nativeTurnId)) return;
            yield* Ref.update(settledTurns, (current) => {
              if (!current.has(nativeTurnId)) {
                return current;
              }
              const updated = new Map(current);
              updated.delete(nativeTurnId);
              return updated;
            });
            yield* Ref.update(offeredContinuationItemsByTurn, (current) => {
              if (!current.has(nativeTurnId)) {
                return current;
              }
              const updated = new Map(current);
              updated.delete(nativeTurnId);
              return updated;
            });
            imageTurns.delete(nativeTurnId);
          });

        /**
         * When a turn is interrupted or failed, Codex often leaves commandExecution
         * items mid-flight (no item/completed). Emit terminal turn items before
         * turn.terminal so the projection never keeps a forever-running command card.
         */
        const terminalizeRunningCommandItems = Effect.fn(
          "CodexAdapter.terminalizeRunningCommandItems",
        )(function* (
          context: ActiveCodexTurnContext,
          nativeTurnId: string,
          status: "interrupted" | "failed" | "cancelled",
          completedAt: DateTime.Utc,
          only?: ReadonlySet<string>,
        ) {
          const items = (yield* Ref.get(runningCommandItemsByTurn)).get(nativeTurnId);
          if (items === undefined || items.size === 0) {
            return;
          }
          for (const tracked of items.values()) {
            if (only !== undefined && !only.has(tracked.id)) continue;
            const nodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: tracked.id,
            });
            const turnItemId = idAllocator.derive.turnItemFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: tracked.id,
            });
            const { ordinal, startedAt } = yield* resolveItemPosition(context, tracked.id);
            const node: OrchestrationV2ExecutionNode = {
              id: nodeId,
              threadId: context.projectionThreadId,
              runId: context.projectionRunId,
              parentNodeId: context.itemParentNodeId,
              rootNodeId: context.rootNodeId,
              kind: "tool_call",
              status,
              countsForRun: false,
              providerThreadId: context.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: codexNativeItemRef(tracked.id),
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt,
              completedAt,
            };
            const turnItem: OrchestrationV2TurnItem = {
              id: turnItemId,
              threadId: context.projectionThreadId,
              runId: context.projectionRunId,
              nodeId,
              providerThreadId: context.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: codexNativeItemRef(tracked.id),
              parentItemId: null,
              ordinal,
              status,
              title: null,
              startedAt,
              completedAt,
              updatedAt: completedAt,
              type: "command_execution",
              ...(status === "interrupted" &&
              context.stoppedAwaitingApprovalItemIds?.has(tracked.id) === true
                ? { toolNonExecutionKind: TOOL_STOPPED_AWAITING_APPROVAL }
                : {}),
              input: tracked.command,
              ...(tracked.aggregatedOutput === undefined
                ? {}
                : { output: tracked.aggregatedOutput }),
            };
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem,
            });
          }
        });

        const listBackgroundTerminals = Effect.fn("CodexAdapter.listBackgroundTerminals")(
          function* (nativeThreadId: string) {
            const terminals: Array<CodexBackgroundTerminalsListPage["data"][number]> = [];
            let cursor: string | null = null;
            while (true) {
              const response: unknown = yield* client.raw.request(
                "thread/backgroundTerminals/list",
                {
                  threadId: nativeThreadId,
                  ...(cursor === null ? {} : { cursor }),
                },
              );
              const page: CodexBackgroundTerminalsListPage =
                yield* decodeCodexBackgroundTerminalsListResponse(response);
              terminals.push(...page.data);
              if (page.nextCursor === null) return terminals;
              cursor = page.nextCursor;
            }
          },
        );

        const terminateBackgroundTerminal = Effect.fn("CodexAdapter.terminateBackgroundTerminal")(
          function* (nativeThreadId: string, processId: string) {
            const response = yield* client.raw
              .request("thread/backgroundTerminals/terminate", {
                threadId: nativeThreadId,
                processId,
              })
              .pipe(
                Effect.catchTags({
                  CodexAppServerProcessExitedError: () => Effect.succeed({ terminated: true }),
                  CodexAppServerInputStreamEndedError: () => Effect.succeed({ terminated: true }),
                  // Unloading kills terminals, so "thread not found" means nothing remains to stop.
                  CodexAppServerRequestError: (error) =>
                    isCodexThreadNotFoundError(error)
                      ? Effect.succeed({ terminated: true })
                      : Effect.fail(error),
                }),
              );
            const result = yield* decodeCodexBackgroundTerminalTerminateResponse(response);
            if (result.terminated) return;
            const terminals = yield* listBackgroundTerminals(nativeThreadId);
            if (terminals.some((terminal) => terminal.processId === processId)) {
              return yield* toProtocolError(
                `Codex background terminal ${processId} remained active after termination.`,
              );
            }
          },
          Effect.timeout("10 seconds"),
        );

        /**
         * Codex can end a turn without item/completed for a command whose shell already
         * exited (openai/codex#53488). Only a live background terminal keeps a command
         * running past its turn; the rest settle as cancelled since their result is unknown.
         */
        const settleExitedCommandItems = Effect.fn("CodexAdapter.settleExitedCommandItems")(
          function* (nativeThreadId: string, nativeTurnId: string) {
            const liveProcessIds = new Set(
              (yield* listBackgroundTerminals(nativeThreadId)).map(
                (terminal) => terminal.processId,
              ),
            );
            yield* turnTerminalizationPermit.withPermits(1)(
              Effect.gen(function* () {
                const context = (yield* Ref.get(settledTurns)).get(nativeTurnId);
                const items = (yield* Ref.get(runningCommandItemsByTurn)).get(nativeTurnId);
                if (context === undefined || items === undefined) return;
                if ((yield* Ref.get(interruptingNativeTurns)).has(nativeTurnId)) return;
                // A command whose process id Codex never sent may own any terminal no tracked command claims.
                const claimed = new Set<string>();
                for (const tracked of (yield* Ref.get(runningCommandItemsByTurn)).values()) {
                  for (const item of tracked.values()) {
                    if (item.processId !== undefined) claimed.add(item.processId);
                  }
                }
                const unclaimedLive = [...liveProcessIds].some((id) => !claimed.has(id));
                const exited = new Set<string>();
                for (const item of items.values()) {
                  if (
                    item.processId === undefined
                      ? !unclaimedLive
                      : !liveProcessIds.has(item.processId)
                  ) {
                    exited.add(item.id);
                  }
                }
                if (exited.size === 0) return;
                yield* terminalizeRunningCommandItems(
                  context,
                  nativeTurnId,
                  "cancelled",
                  yield* DateTime.now,
                  exited,
                );
                // Keep the settled context: a late item/completed still routes its result and wake.
                for (const itemId of exited) yield* clearRunningCommandItem(nativeTurnId, itemId);
                yield* Ref.update(unknownOutcomeCommandItemsByTurn, (current) =>
                  new Map(current).set(
                    nativeTurnId,
                    new Set([...(current.get(nativeTurnId) ?? []), ...exited]),
                  ),
                );
              }),
            );
          },
          Effect.timeout("10 seconds"),
          // Older Codex builds lack the list method; their commands keep today's behaviour.
          Effect.catch((cause) =>
            Effect.logWarning("orchestration-v2.codex-exited-command-settle-failed", { cause }),
          ),
        );

        /**
         * Yielded exec cells can start MCP / dynamic tools that never receive
         * item/completed when functions.wait terminates the cell. Persistent tools
         * can outlive the root turn and must stay running.
         */
        const terminalizeRunningDynamicTools = Effect.fn(
          "CodexAdapter.terminalizeRunningDynamicTools",
        )(function* (
          context: ActiveCodexTurnContext,
          nativeTurnId: string,
          status: "cancelled" | "interrupted" | "failed",
          completedAt: DateTime.Utc,
          includePersistent: boolean,
        ) {
          const items = (yield* Ref.get(runningDynamicToolsByTurn)).get(nativeTurnId);
          if (items === undefined || items.size === 0) {
            return;
          }
          for (const tracked of items.values()) {
            if (!includePersistent && isPersistentCodexDynamicTool(tracked)) {
              continue;
            }
            const artifacts = yield* buildDynamicToolArtifacts(context, tracked);
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: {
                ...artifacts.node,
                status,
                completedAt,
              },
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: {
                ...artifacts.turnItem,
                status,
                completedAt,
                updatedAt: completedAt,
              },
            });
          }
          yield* Ref.update(runningDynamicToolsByTurn, (current) => {
            if (!current.has(nativeTurnId)) {
              return current;
            }
            const remaining = new Map(current.get(nativeTurnId) ?? []);
            for (const tracked of remaining.values()) {
              if (includePersistent || !isPersistentCodexDynamicTool(tracked)) {
                remaining.delete(tracked.id);
              }
            }
            const updated = new Map(current);
            if (remaining.size === 0) {
              updated.delete(nativeTurnId);
            } else {
              updated.set(nativeTurnId, remaining);
            }
            return updated;
          });
        });

        const resolveItemPosition =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            context: ActiveCodexTurnContext,
            nativeItemId: string,
            startedAt?: DateTime.Utc,
          ) {
            // Read the clock first so the lookup and the insert run without yielding.
            const now = startedAt ?? (yield* DateTime.now);
            const existing = context.itemPositions.get(nativeItemId);
            if (existing !== undefined) {
              return existing;
            }
            const position = {
              ordinal: context.providerTurnOrdinal * 100 + context.itemPositions.size + 1,
              startedAt: now,
            };
            context.itemPositions.set(nativeItemId, position);
            return position;
          });

        const emitSystemNotice = Effect.fn("CodexAdapter.emitSystemNotice")(function* (
          context: ActiveCodexTurnContext,
          nativeItemId: string,
          title: string,
          message: string,
          level?: "warning",
        ) {
          const { ordinal, startedAt } = yield* resolveItemPosition(context, nativeItemId);
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CODEX_PROVIDER,
            turnItem: {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: CODEX_PROVIDER,
                nativeItemId,
              }),
              threadId: context.projectionThreadId,
              runId: context.projectionRunId,
              nodeId: context.providerNodeId,
              providerThreadId: context.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: { ...codexNativeItemRef(nativeItemId), strength: "weak" },
              parentItemId: null,
              ordinal,
              type: "system_notice",
              status: "completed",
              title,
              message,
              ...(level === undefined ? {} : { level }),
              startedAt,
              completedAt: startedAt,
              updatedAt: startedAt,
            },
          });
        });

        const resolveItemOrdinal = (context: ActiveCodexTurnContext, nativeItemId: string) =>
          resolveItemPosition(context, nativeItemId).pipe(
            Effect.map((position) => position.ordinal),
          );

        const nextProviderTurnOrdinal = (
          providerThreadId: OrchestrationV2ProviderThread["id"],
          minimum: number,
        ) =>
          Ref.modify(nextProviderTurnOrdinals, (current) => {
            const previous = current.get(String(providerThreadId));
            const next = previous === undefined ? minimum : Math.max(previous + 1, minimum);
            const updated = new Map(current);
            updated.set(String(providerThreadId), next);
            return [next, updated];
          });

        const emitSubagentTaskUpdate =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (input: {
            readonly subagent: CodexSubagentThreadContext;
            readonly status: OrchestrationV2Subagent["status"];
            readonly result?: string | null;
            readonly completedAt?: DateTime.Utc | null;
            readonly startedAt?: DateTime.Utc;
            readonly reopen?: boolean;
            readonly progress?: string;
          }) {
            const now = yield* DateTime.now;
            const prior = input.reopen
              ? (({ progress: _staleProgress, ...rest }) => rest)(input.subagent.task)
              : input.subagent.task;
            const settled = !isOrchestrationV2WorkActive(prior.status);
            // Late snapshots must not reopen completed children; only new turns may.
            if (settled && isOrchestrationV2WorkActive(input.status) && !input.reopen) return;
            const status = settled && !input.reopen ? prior.status : input.status;
            const completedAt = isOrchestrationV2WorkActive(status)
              ? null
              : (prior.completedAt ?? input.completedAt ?? now);
            const task = {
              ...prior,
              status,
              ...(input.reopen
                ? {
                    runId: input.subagent.parentContext.projectionRunId,
                    parentNodeId: input.subagent.parentContext.itemParentNodeId,
                  }
                : {}),
              startedAt: input.startedAt ?? prior.startedAt,
              ...(input.progress === undefined ? {} : { progress: input.progress }),
              result: input.result === undefined ? input.subagent.task.result : input.result,
              completedAt,
              updatedAt: now,
            } satisfies OrchestrationV2Subagent;
            input.subagent.task = task;
            if (input.startedAt !== undefined) input.subagent.startedAt = input.startedAt;

            yield* emitProviderEvent({
              type: "subagent.updated",
              driver: CODEX_PROVIDER,
              subagent: task,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: {
                id: input.subagent.turnItemId,
                threadId: task.threadId,
                runId: task.runId,
                nodeId: task.id,
                providerThreadId: task.providerThreadId,
                providerTurnId: input.subagent.parentContext.providerTurnId,
                nativeItemRef: task.nativeTaskRef,
                parentItemId: null,
                ordinal: input.subagent.turnItemOrdinal,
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
          });

        // A native child's running item is the line its parent's subagent row shows.
        const reportSubagentProgress =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (context: ActiveCodexTurnContext, progress: string | null) {
            const subagent = context.subagent;
            const line = progress?.trim();
            if (subagent === null || !line) return;
            if (!isOrchestrationV2WorkActive(subagent.task.status)) return;
            if (subagent.task.progress === line) return;
            yield* emitSubagentTaskUpdate({
              subagent,
              status: subagent.task.status,
              progress: line,
            });
          });

        // A child turn that starts after its parent was stopped must not run.
        const interruptTurnOfStoppedLineage =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            parent: ActiveCodexTurnContext,
            nativeThreadId: string,
            nativeTurnId: string,
          ) {
            const terminalizedNativeTurns = yield* Ref.get(terminalizedNonCompletedNativeTurns);
            let ancestor: ActiveCodexTurnContext | undefined = parent;
            while (ancestor !== undefined) {
              if (terminalizedNativeTurns.has(ancestor.nativeTurnId)) {
                // Fork requests off the notification reader so it can read their responses.
                yield* requestTurnInterrupt({
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                }).pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning("orchestration-v2.codex-late-subagent-interrupt-failed", {
                      nativeThreadId,
                      nativeTurnId,
                      cause,
                    }),
                  ),
                  Effect.timeoutOrElse({
                    duration: "10 seconds",
                    orElse: () =>
                      Effect.logWarning("orchestration-v2.codex-late-subagent-interrupt-timeout", {
                        nativeThreadId,
                        nativeTurnId,
                      }),
                  }),
                  Effect.forkIn(scope),
                );
                return true;
              }
              ancestor = ancestor.subagent?.parentContext;
            }
            return false;
          });

        const emitSubagentProviderTurnStarted =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            subagent: CodexSubagentThreadContext,
            turn: PendingCodexSubagentTurnStarted,
          ) {
            if (subagent.nativeTurnIds.has(turn.nativeTurnId)) return;
            subagent.nativeTurnIds.add(turn.nativeTurnId);
            const parentNativeThreadId = yield* getNativeThreadId(
              subagent.parentContext.providerThread,
            );
            const currentParent = yield* findActiveTurnByNativeThreadId(parentNativeThreadId);
            if (currentParent !== undefined) subagent.parentContext = currentParent;
            const nativeThreadId = yield* getNativeThreadId(subagent.providerThread);
            if (
              yield* interruptTurnOfStoppedLineage(
                subagent.parentContext,
                nativeThreadId,
                turn.nativeTurnId,
              )
            )
              return;
            const providerTurnId = idAllocator.derive.providerTurn({
              driver: CODEX_PROVIDER,
              nativeTurnId: turn.nativeTurnId,
            });
            const providerTurnOrdinal = yield* nextProviderTurnOrdinal(
              subagent.providerThread.id,
              1,
            );
            const providerNodeId =
              providerTurnOrdinal === 1
                ? subagent.childRootNodeId
                : idAllocator.derive.nodeFromProviderItem({
                    driver: CODEX_PROVIDER,
                    nativeItemId: `${turn.nativeTurnId}:thread-root`,
                  });
            const activeContext: ActiveCodexTurnContext = {
              input: subagent.parentContext.input,
              projectionAppThread: subagent.childThread,
              projectionThreadId: subagent.childThreadId,
              projectionRunId: null,
              nativeTurnId: turn.nativeTurnId,
              providerThread: subagent.providerThread,
              providerTurnId,
              providerTurnOrdinal,
              providerNodeId,
              providerNodeStartedAt: turn.startedAt,
              itemParentNodeId: providerNodeId,
              rootNodeId: providerNodeId,
              subagent,
              startedAt: turn.startedAt,
              itemPositions: new Map(),
              fileChangeKindsByItem: new Map(),
              messagePhases: new Map(),
              asyncMessageIds: new Set(),
              finalAnswerItemIds: new Set(),
              completedFinalAnswerTexts: new Set(),
              compactionStartUsage: new Map(),
              runningWebSearchItems: new Map(),
              runningFileChangeItems: new Map(),
            };
            beginTurnTokenUsage(activeContext);
            endSessionApprovalsOnModeChange(activeContext);
            yield* Ref.update(activeTurns, (current) => {
              const updated = new Map(current);
              updated.set(turn.nativeTurnId, activeContext);
              return updated;
            });
            yield* emitSubagentTaskUpdate({
              subagent,
              status: "running",
              startedAt: turn.startedAt,
              ...(providerTurnOrdinal > 1 ? { reopen: true, result: null } : {}),
            });
            const now = yield* DateTime.now;
            yield* emitProviderEvent({
              type: "provider_thread.updated",
              driver: CODEX_PROVIDER,
              providerThread: {
                ...subagent.providerThread,
                status: "active",
                updatedAt: now,
              },
            });
            yield* emitProviderEvent({
              type: "provider_turn.updated",
              driver: CODEX_PROVIDER,
              threadId: subagent.childThreadId,
              providerTurn: {
                id: providerTurnId,
                providerThreadId: subagent.providerThread.id,
                nodeId: providerNodeId,
                runAttemptId: null,
                nativeTurnRef: {
                  driver: CODEX_PROVIDER,
                  nativeId: turn.nativeTurnId,
                  strength: "strong",
                },
                ordinal: activeContext.providerTurnOrdinal,
                status: "running",
                startedAt: turn.startedAt,
                completedAt: null,
              },
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: {
                id: providerNodeId,
                threadId: subagent.childThreadId,
                runId: null,
                parentNodeId: null,
                rootNodeId: providerNodeId,
                kind: "root_turn",
                status: "running",
                countsForRun: false,
                providerThreadId: subagent.providerThread.id,
                providerTurnId,
                nativeItemRef: subagent.task.nativeTaskRef,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: turn.startedAt,
                completedAt: null,
              },
            });
          });

        const rememberSubagentTurnStarted =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (input: {
            readonly nativeThreadId: string;
            readonly nativeTurnId: string;
            readonly startedAt: DateTime.Utc;
          }) {
            const subagent = (yield* Ref.get(subagentThreads)).get(input.nativeThreadId);
            if (subagent !== undefined) {
              yield* emitSubagentProviderTurnStarted(subagent, input);
              return;
            }
            let messaged = messagedSubagents.get(input.nativeThreadId);
            if (messaged !== undefined) {
              const parentNativeThreadId = yield* getNativeThreadId(
                messaged.context.providerThread,
              );
              const context =
                (yield* findActiveTurnByNativeThreadId(parentNativeThreadId)) ?? messaged.context;
              if (
                yield* interruptTurnOfStoppedLineage(
                  context,
                  input.nativeThreadId,
                  input.nativeTurnId,
                )
              )
                return;
              messaged = { ...messaged, context };
            }
            yield* Ref.update(pendingSubagentTurns, (current) => {
              const updated = new Map(current);
              updated.set(input.nativeThreadId, [
                ...(updated.get(input.nativeThreadId) ?? []),
                { nativeTurnId: input.nativeTurnId, startedAt: input.startedAt },
              ]);
              return updated;
            });
            if (messaged !== undefined) {
              messagedSubagents.delete(input.nativeThreadId);
              yield* registerSubagentActivity(messaged);
            }
          });

        const updateSubagentSelection = Effect.fnUntraced(function* (
          nativeThreadId: string,
          value: string | null,
          effort?: string | null,
          tier?: string | null,
        ) {
          const model = value?.trim();
          if (!model) return;
          const previous = subagentSelections.get(nativeThreadId);
          const previousOptions = previous?.options;
          const options =
            effort === undefined && tier === undefined
              ? previousOptions
              : [
                  ...(previousOptions ?? []).filter(({ id }) =>
                    id === "reasoningEffort"
                      ? effort === undefined
                      : id === "serviceTier" && tier === undefined,
                  ),
                  ...[
                    { id: "reasoningEffort", value: effort },
                    { id: "serviceTier", value: tier },
                  ].flatMap(({ id, value }) =>
                    value?.trim() ? [{ id, value: value.trim() }] : [],
                  ),
                ];
          const selection = {
            model,
            ...(options === undefined ? {} : { options }),
          };
          subagentSelections.set(nativeThreadId, selection);
          const subagent = (yield* Ref.get(subagentThreads)).get(nativeThreadId);
          if (subagent === undefined) return;
          const modelSelection = { instanceId: subagent.task.providerInstanceId, ...selection };
          if (
            subagent.task.modelSelection &&
            modelSelectionsEqual(subagent.task.modelSelection, modelSelection)
          )
            return;
          subagent.task = {
            ...subagent.task,
            model,
            modelSelection,
            updatedAt: yield* DateTime.now,
          };
          yield* emitProviderEvent({
            type: "subagent.updated",
            driver: CODEX_PROVIDER,
            subagent: subagent.task,
          });
        });

        const registerSubagentThread =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (input: {
            readonly context: ActiveCodexTurnContext;
            readonly nativeThreadId: string;
            readonly nativeItemId: string;
            readonly nativeToolCallId: string;
            readonly prompt: string;
            readonly title: string | null;
            readonly model: string | null;
            readonly reasoningEffort?: string | null | undefined;
            readonly ordinal: number;
            readonly emitInitialPrompt: boolean;
            readonly resumed?: boolean;
          }) {
            const registeredSubagents = yield* Ref.get(subagentThreads);
            if (input.model && !subagentSelections.has(input.nativeThreadId)) {
              yield* updateSubagentSelection(
                input.nativeThreadId,
                input.model,
                input.reasoningEffort,
              );
            }
            if (registeredSubagents.has(input.nativeThreadId)) {
              return;
            }

            const now = yield* DateTime.now;
            const subagentNodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: input.nativeItemId,
            });
            const childRootNodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: `${input.nativeItemId}:thread-root`,
            });
            const childThreadId = idAllocator.derive.subagentThread({
              driver: CODEX_PROVIDER,
              nativeThreadId: input.nativeThreadId,
            });
            const turnItemOrdinal = yield* resolveItemOrdinal(input.context, input.nativeItemId);
            const providerThread = {
              id: idAllocator.derive.providerThread({
                driver: CODEX_PROVIDER,
                nativeThreadId: input.nativeThreadId,
              }),
              driver: CODEX_PROVIDER,
              providerInstanceId: input.context.input.modelSelection.instanceId,
              providerSessionId: input.context.providerThread.providerSessionId,
              appThreadId: childThreadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: CODEX_PROVIDER,
                nativeId: input.nativeThreadId,
                strength: "strong" as const,
              },
              nativeConversationHeadRef: null,
              status: "idle" as const,
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: {
                providerThreadId: input.context.providerThread.id,
                providerTurnId: input.context.providerTurnId,
              },
              createdAt: now,
              updatedAt: now,
            } satisfies OrchestrationV2ProviderThread;
            const reportedSelection = subagentSelections.get(input.nativeThreadId);
            const task = {
              id: subagentNodeId,
              threadId: input.context.projectionThreadId,
              runId: input.context.projectionRunId,
              parentNodeId: input.context.itemParentNodeId,
              origin: "provider_native",
              createdBy: "agent",
              driver: CODEX_PROVIDER,
              providerInstanceId: input.context.input.modelSelection.instanceId,
              providerThreadId: providerThread.id,
              childThreadId,
              nativeTaskRef: codexNativeItemRef(input.nativeItemId),
              prompt: input.prompt,
              title: input.title,
              model: reportedSelection?.model ?? input.model,
              modelSelection: reportedSelection
                ? {
                    instanceId: input.context.input.modelSelection.instanceId,
                    ...reportedSelection,
                  }
                : undefined,
              status: "running",
              result: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            } satisfies OrchestrationV2Subagent;
            const childThread = makeSubagentChildThread({
              parentThread: input.context.projectionAppThread,
              childThreadId,
              parentNodeId: subagentNodeId,
              activeProviderThreadId: providerThread.id,
              providerInstanceId: input.context.input.modelSelection.instanceId,
              // A child's effort can differ from the parent's. Until Codex reports it, show none.
              modelSelection: task.modelSelection ?? {
                ...input.context.input.modelSelection,
                model: task.model ?? input.context.input.modelSelection.model,
                options: (input.context.input.modelSelection.options ?? []).filter(
                  ({ id }) => id !== "reasoningEffort",
                ),
              },
              title: subagentThreadTitle({
                parentTitle: input.context.projectionAppThread.title,
                prompt: task.prompt,
                title: task.title,
                ordinal: input.ordinal,
              }),
              now,
              createdBy: "agent",
              creationSource: "provider",
            });
            const subagent = {
              parentContext: input.context,
              providerThread,
              childThread,
              subagentNodeId,
              childRootNodeId,
              childThreadId,
              nativeTurnIds: new Set<string>(),
              startedAt: now,
              turnItemId: idAllocator.derive.turnItemFromProviderItem({
                driver: CODEX_PROVIDER,
                nativeItemId: input.nativeItemId,
              }),
              turnItemOrdinal,
              task,
            } satisfies CodexSubagentThreadContext;

            if (input.resumed === true) {
              // Continue after the turns stored before this session; ordinals are unique per thread.
              const latest = yield* (
                input.context.input.readLatestProviderTurnOrdinal?.({
                  threadId: childThreadId,
                  providerThreadId: providerThread.id,
                }) ?? Effect.succeed(0)
              );
              yield* Ref.update(nextProviderTurnOrdinals, (current) =>
                new Map(current).set(
                  String(providerThread.id),
                  Math.max(current.get(String(providerThread.id)) ?? 0, latest),
                ),
              );
            }
            yield* Ref.update(subagentThreads, (current) => {
              const updated = new Map(current);
              updated.set(input.nativeThreadId, subagent);
              return updated;
            });
            // Startup can arrive before Codex identifies the thread as a child.
            startingMcpServers.delete(input.nativeThreadId);
            pendingMcpStartup.delete(input.nativeThreadId);
            yield* emitProviderEvent({
              type: "app_thread.created",
              driver: CODEX_PROVIDER,
              appThread: childThread,
              ...(input.resumed === true ? { createOnly: true } : {}),
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: {
                id: subagentNodeId,
                threadId: input.context.projectionThreadId,
                runId: input.context.projectionRunId,
                parentNodeId: input.context.itemParentNodeId,
                rootNodeId: input.context.rootNodeId,
                kind: "subagent",
                status: "running",
                countsForRun: false,
                providerThreadId: providerThread.id,
                providerTurnId: input.context.providerTurnId,
                nativeItemRef: codexNativeItemRef(input.nativeToolCallId),
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: null,
              },
            });
            // A resumed child's next turn gets its own root node.
            if (input.resumed !== true)
              yield* emitProviderEvent({
                type: "node.updated",
                driver: CODEX_PROVIDER,
                node: {
                  id: childRootNodeId,
                  threadId: childThreadId,
                  runId: null,
                  parentNodeId: null,
                  rootNodeId: childRootNodeId,
                  kind: "root_turn",
                  status: "running",
                  countsForRun: false,
                  providerThreadId: providerThread.id,
                  providerTurnId: null,
                  nativeItemRef: codexNativeItemRef(input.nativeItemId),
                  runtimeRequestId: null,
                  checkpointScopeId: null,
                  startedAt: now,
                  completedAt: null,
                },
              });
            yield* emitProviderEvent({
              type: "provider_thread.updated",
              driver: CODEX_PROVIDER,
              providerThread,
            });
            if (input.emitInitialPrompt && input.prompt.length > 0) {
              const promptNativeItemId = `${input.nativeItemId}:prompt`;
              const promptArtifacts = makeSubagentConversationArtifacts({
                senderThreadId: input.context.projectionThreadId,
                messageId: idAllocator.derive.messageFromProviderItem({
                  driver: CODEX_PROVIDER,
                  nativeItemId: promptNativeItemId,
                }),
                turnItemId: idAllocator.derive.turnItemFromProviderItem({
                  driver: CODEX_PROVIDER,
                  nativeItemId: promptNativeItemId,
                }),
                threadId: childThreadId,
                rootNodeId: childRootNodeId,
                providerThreadId: providerThread.id,
                providerTurnId: null,
                nativeItemRef: codexNativeItemRef(promptNativeItemId),
                role: "user",
                text: input.prompt,
                ordinal: 100,
                now,
              });
              yield* emitProviderEvent({
                type: "message.updated",
                driver: CODEX_PROVIDER,
                message: promptArtifacts.message,
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: promptArtifacts.turnItem,
              });
            }
            yield* emitSubagentTaskUpdate({
              subagent,
              status: "running",
            });

            const pendingTurns = yield* Ref.modify(pendingSubagentTurns, (current) => {
              const pending = current.get(input.nativeThreadId) ?? [];
              const updated = new Map(current);
              updated.delete(input.nativeThreadId);
              return [pending, updated];
            });
            for (const pendingTurn of pendingTurns) {
              yield* emitSubagentProviderTurnStarted(subagent, pendingTurn);
            }
            if (task.model === null) {
              yield* client.raw
                .request("thread/read", { threadId: input.nativeThreadId, includeTurns: false })
                .pipe(
                  Effect.flatMap(decodeCodexChildThread),
                  Effect.map((response): typeof CodexChildSelection.Type | null =>
                    response.thread.id === input.nativeThreadId && response.thread.model?.trim()
                      ? {
                          thread: response.thread,
                          model: response.thread.model,
                          reasoningEffort: response.thread.reasoningEffort,
                        }
                      : null,
                  ),
                  Effect.orElseSucceed(() => null),
                  Effect.filterOrElse(
                    (response) => !(response === null),
                    (_response) =>
                      client.raw
                        .request("thread/resume", {
                          threadId: input.nativeThreadId,
                          excludeTurns: true,
                        })
                        .pipe(Effect.flatMap(decodeCodexChildModel)),
                  ),
                  Effect.timeout("5 seconds"),
                  Effect.flatMap((response) =>
                    response.thread.id === input.nativeThreadId &&
                    !subagentSelections.has(input.nativeThreadId)
                      ? updateSubagentSelection(
                          input.nativeThreadId,
                          response.model,
                          response.reasoningEffort,
                          response.serviceTier,
                        )
                      : Effect.void,
                  ),
                  Effect.ignore,
                  Effect.forkIn(scope),
                );
            }
          });

        const registerSubagentThreads =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (input: {
            readonly context: ActiveCodexTurnContext;
            readonly item: CodexCollabAgentToolCallItem;
          }) {
            if (input.item.tool !== "spawnAgent" || input.item.receiverThreadIds.length === 0) {
              return;
            }

            for (const [index, nativeThreadId] of input.item.receiverThreadIds.entries()) {
              const model =
                typeof input.item.model === "string" && input.item.model.length > 0
                  ? input.item.model
                  : null;
              yield* registerSubagentThread({
                context: input.context,
                nativeThreadId,
                nativeItemId: `${input.item.id}:${nativeThreadId}`,
                nativeToolCallId: input.item.id,
                prompt: input.item.prompt ?? "",
                title: null,
                model,
                reasoningEffort: input.item.reasoningEffort,
                ordinal: index + 1,
                emitInitialPrompt: true,
              });
            }
          });

        const registerSubagentActivity =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (input: {
            readonly context?: ActiveCodexTurnContext;
            readonly item: CodexSubAgentActivityItem;
          }) {
            const registeredSubagents = yield* Ref.get(subagentThreads);
            // A fresh session (server restart, idle release) sees an existing child only as interacted.
            const resumed =
              input.item.kind === "interacted" &&
              !registeredSubagents.has(input.item.agentThreadId);
            if (input.item.kind === "started" || resumed) {
              const context = input.context;
              if (context === undefined) return;
              // A child can message its root, which is never one of its subagents.
              if (
                resumed &&
                context.input.providerThread.nativeThreadRef?.nativeId === input.item.agentThreadId
              )
                return;
              // A message alone does not wake a finished child, so record it once a turn starts.
              if (
                resumed &&
                !(yield* Ref.get(pendingSubagentTurns)).has(input.item.agentThreadId)
              ) {
                messagedSubagents.set(input.item.agentThreadId, { context, item: input.item });
                startingMcpServers.delete(input.item.agentThreadId);
                pendingMcpStartup.delete(input.item.agentThreadId);
                return;
              }
              const ordinal =
                Array.from(registeredSubagents.values()).filter(
                  (subagent) => subagent.parentContext.rootNodeId === context.rootNodeId,
                ).length + 1;
              yield* registerSubagentThread({
                context,
                nativeThreadId: input.item.agentThreadId,
                nativeItemId: `${input.item.id}:${input.item.agentThreadId}`,
                nativeToolCallId: input.item.id,
                prompt: "",
                title: input.item.agentPath,
                model: input.item.model || null,
                reasoningEffort: input.item.reasoningEffort,
                ordinal,
                emitInitialPrompt: false,
                resumed,
              });
              return;
            }

            const subagent = registeredSubagents.get(input.item.agentThreadId);
            if (subagent === undefined) {
              return;
            }

            if (input.item.kind === "interrupted" || input.item.kind === "completed") {
              yield* emitSubagentTaskUpdate({
                subagent,
                status: input.item.kind,
              });
            }
          });

        const updateSubagentStates =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (input: { readonly item: CodexCollabAgentToolCallItem }) {
            const subagents = yield* Ref.get(subagentThreads);
            for (const [nativeThreadId, state] of Object.entries(input.item.agentsStates)) {
              const subagent = subagents.get(nativeThreadId);
              if (subagent === undefined) {
                continue;
              }
              const statuses = {
                pendingInit: "pending",
                running: "running",
                interrupted: "interrupted",
                completed: "completed",
                errored: "failed",
                shutdown: "cancelled",
                notFound: "failed",
              } as const satisfies Record<
                CodexSchema.V2CollabAgentStatus,
                OrchestrationV2Subagent["status"]
              >;
              const status = statuses[state.status];
              yield* emitSubagentTaskUpdate({
                subagent,
                status,
                ...(state.message === null ? {} : { result: state.message }),
              });
            }
          });

        const resolvePlanId =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (context: ActiveCodexTurnContext, planKey: string) {
            const existing = (yield* Ref.get(planIds)).get(planKey);
            if (existing !== undefined) {
              return existing;
            }
            const planId = yield* idAllocator.allocate.plan({
              threadId: context.projectionThreadId,
              ...(context.projectionRunId === null ? {} : { runId: context.projectionRunId }),
              driver: CODEX_PROVIDER,
            });
            yield* Ref.update(planIds, (current) => {
              const updated = new Map(current);
              updated.set(planKey, planId);
              return updated;
            });
            return planId;
          });

        const resolveCodexAttachment = Effect.fn("CodexAdapter.resolveCodexAttachment")(function* (
          attachment: ChatAttachment,
        ) {
          const attachmentPath = resolveAttachmentPath({
            attachmentsDir: serverConfig.attachmentsDir,
            attachment,
          });
          if (attachmentPath === null) {
            return yield* toProtocolError(`Invalid attachment id '${attachment.id}'`);
          }
          const bytes = yield* fileSystem.readFile(attachmentPath).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CODEX_PROVIDER,
                  detail: `Failed to read attachment '${attachment.id}'.`,
                  reason: "attachment_unreadable",
                  payload: cause,
                }),
            ),
          );
          return {
            type: "image" as const,
            url: `data:${imageMimeTypeFromBytes(bytes) ?? attachment.mimeType};base64,${Buffer.from(bytes).toString("base64")}`,
          } satisfies CodexSchema.V2UserInput;
        });

        const codexEncodedAudioBudget = 50 * 1024 * 1024;
        // Codex caps each audio data URL at 50 MiB, `data:audio/wav;base64,` prefix included. Base64 comes
        // in 4-character blocks, so reserving 24 gives the exact boundary for any 21-24 character prefix.
        const codexAudioFileBudget = ((codexEncodedAudioBudget - 24) / 4) * 3;

        // A queued message can outlive the original file size.
        const nativeAudioBytes = Effect.fn("CodexAdapter.nativeAudioBytes")(
          function* (path: string, extension: string, remainingEncodedBytes: number) {
            const file = yield* fileSystem.open(path);
            const size = Number((yield* file.stat).size);
            if (!(yield* isCodexAudio(file, extension, size))) return undefined;
            return {
              size,
              decoded:
                size > remainingEncodedBytes
                  ? size
                  : yield* codexDecodedAudioBytes(file, extension, size),
            };
          },
          Effect.scoped,
          Effect.orElseSucceed(() => undefined),
        );

        const toCodexInput = Effect.fn("CodexAdapter.toCodexInput")(function* (
          message: ProviderAdapter.ProviderAdapterTurnMessage,
          model: string,
        ) {
          yield* waitForMentionedPlugin(message.text);
          const inputItems: Array<CodexSchema.V2UserInput> = [];
          const text = yield* providerMessageTextWithAttachmentPaths({
            text: codexSkillMentionText(message.text),
            attachments: message.attachments,
            resolveExtractedTextPath: (path) =>
              DocumentText.resolveExtractedTextPath(path).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
              ),
            resolveAttachmentPath: (attachment) =>
              resolveAttachmentPath({ attachmentsDir: serverConfig.attachmentsDir, attachment }),
          });
          if (text.length > 0) {
            inputItems.push({
              type: "text",
              text,
            });
          }
          let sendAudio: boolean | undefined;
          let audioBytes = 0;
          let decodedAudioBytes = 0;
          let oversizedAudio = false;
          for (const attachment of message.attachments) {
            if (isProviderNativeImageAttachment(attachment)) {
              inputItems.push(yield* resolveCodexAttachment(attachment));
              continue;
            }
            if (attachment.type !== "file") continue;
            const extension = attachmentFileExtension(attachment.name);
            if (!codexAudioExtensions.has(extension)) continue;
            sendAudio ??=
              adapterOptions.resolveRuntime === undefined &&
              adapterOptions.models !== undefined &&
              (yield* adapterOptions.models).some(
                (candidate) => candidate.slug === model && candidate.supportsAudioInput,
              );
            if (!sendAudio) continue;
            const path = resolveAttachmentPath({
              attachmentsDir: serverConfig.attachmentsDir,
              attachment,
            });
            if (path === null) continue;
            if (
              oversizedAudio ||
              audioBytes > codexEncodedAudioBudget ||
              decodedAudioBytes > codexDecodedAudioBudget
            ) {
              continue;
            }
            const audio = yield* nativeAudioBytes(
              path,
              extension,
              codexEncodedAudioBudget - audioBytes,
            );
            if (audio === undefined) continue;
            oversizedAudio ||= audio.size > codexAudioFileBudget;
            audioBytes += audio.size;
            decodedAudioBytes += audio.decoded;
            inputItems.push({ type: "localAudio", path });
          }
          // Send audio natively only when every clip and the request as a whole fit Codex's limits.
          if (
            oversizedAudio ||
            audioBytes > codexEncodedAudioBudget ||
            decodedAudioBytes > codexDecodedAudioBudget
          ) {
            return inputItems.filter((item) => item.type !== "localAudio");
          }
          if (inputItems.length === 0) {
            return yield* toProtocolError("Turn requires non-empty text or attachments.");
          }
          return inputItems;
        });

        // Reasoning and assistant-text coalescers build these artifacts on every streamed update.
        const buildAgentMessageArtifacts = Effect.fnUntraced(function* (
          context: ActiveCodexTurnContext,
          item: {
            readonly id: string;
            readonly text: string;
            readonly attachments?: ReadonlyArray<ChatAttachment>;
            readonly interrupted?: boolean;
            readonly discarded?: boolean;
          },
          completed: boolean,
        ) {
          const updatedAt = yield* DateTime.now;
          const completedAt = completed ? updatedAt : null;
          const status = item.discarded
            ? "cancelled"
            : item.interrupted
              ? "interrupted"
              : completed
                ? "completed"
                : "running";
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId: item.id,
          });
          const { ordinal, startedAt } = yield* resolveItemPosition(context, item.id);
          const messageId = idAllocator.derive.messageFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId: item.id,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId: item.id,
          });
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: context.projectionThreadId,
            runId: context.projectionRunId,
            parentNodeId: context.itemParentNodeId,
            rootNodeId: context.rootNodeId,
            kind: "assistant_message",
            status,
            countsForRun: false,
            providerThreadId: context.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeItemRef: codexNativeItemRef(item.id),
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt,
            completedAt,
          };
          const message: OrchestrationV2ConversationMessage = {
            createdBy: "agent",
            creationSource: "provider",
            id: messageId,
            threadId: context.projectionThreadId,
            runId: context.projectionRunId,
            nodeId,
            role: "assistant",
            text: item.text,
            // The stored message owns the file for cleanup. The feed renders the turn item's embed.
            attachments: item.attachments ?? [],
            streaming: !completed,
            createdAt: startedAt,
            updatedAt,
          };
          const turnItem: OrchestrationV2TurnItem = {
            id: turnItemId,
            threadId: context.projectionThreadId,
            runId: context.projectionRunId,
            nodeId,
            providerThreadId: context.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeItemRef: codexNativeItemRef(item.id),
            parentItemId: null,
            ordinal,
            status,
            title: null,
            startedAt,
            completedAt,
            updatedAt,
            type: "assistant_message",
            ...(context.messagePhases.has(item.id)
              ? { phase: context.messagePhases.get(item.id) }
              : {}),
            ...(context.asyncMessageIds.has(item.id) ? { delivery: "async" as const } : {}),
            messageId,
            text: item.text,
            streaming: !completed,
          };
          return { node, message, turnItem };
        });

        // Coalesce token bursts to avoid a database write per token.
        const reasoningParts = new Map<
          string,
          { turnId: string; nativeItemId: string; stream: "summary" | "content"; index: number }
        >();
        const reasoningDeltas = yield* makeProviderTextDeltaCoalescer({
          flushIntervalMs: CODEX_ASSISTANT_DELTA_FLUSH_INTERVAL_MS,
          emit:
            /* Provider events include streaming deltas; avoid a span for each update. */
            Effect.fnUntraced(function* (update) {
              const part = reasoningParts.get(update.itemId);
              if (part === undefined) return;
              const context = yield* awaitActiveTurn(update.turnId);
              if (context === undefined) return;
              const artifacts = yield* buildAgentMessageArtifacts(
                context,
                { id: update.itemId, text: update.text },
                update.completed,
              );
              const interrupted = (yield* Ref.get(terminalizedNonCompletedNativeTurns)).has(
                update.turnId,
              );
              const { messageId: _messageId, ...item } = artifacts.turnItem;
              const nativeItemRef = codexNativeItemRef(part.nativeItemId);
              yield* emitProviderEvent({
                type: "node.updated",
                driver: CODEX_PROVIDER,
                node: {
                  ...artifacts.node,
                  kind: "reasoning",
                  nativeItemRef,
                  ...(interrupted ? { status: "interrupted" as const } : {}),
                },
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: {
                  ...item,
                  type: "reasoning",
                  nativeItemRef,
                  ...(interrupted ? { status: "interrupted" as const } : {}),
                },
              });
            }),
        });
        const reasoningPartKey = (
          turnId: string,
          nativeItemId: string,
          stream: "summary" | "content",
          index: number,
        ) => {
          const key = JSON.stringify([turnId, nativeItemId, stream, index]);
          reasoningParts.set(key, { turnId, nativeItemId, stream, index });
          return key;
        };
        const appendReasoning = Effect.fn("CodexAdapter.appendReasoning")(function* (
          payload: { turnId: string; itemId: string; delta: string },
          stream: "summary" | "content",
          index: number,
        ) {
          const context = yield* awaitActiveTurn(payload.turnId);
          if (context === undefined || payload.delta.length === 0) return;
          yield* completeProviderRetry(context, yield* DateTime.now);
          const itemId = reasoningPartKey(payload.turnId, payload.itemId, stream, index);
          // Reserve positions before delayed flushes so later tools stay after them.
          yield* resolveItemOrdinal(context, itemId);
          yield* reasoningDeltas.append({ turnId: payload.turnId, itemId, delta: payload.delta });
        });
        const completeReasoning = Effect.fn("CodexAdapter.completeReasoning")(function* (
          turnId: string,
          item: { id: string; summary?: ReadonlyArray<string>; content?: ReadonlyArray<string> },
        ) {
          for (const stream of ["summary", "content"] as const) {
            for (const [index] of (item[stream] ?? []).entries()) {
              reasoningPartKey(turnId, item.id, stream, index);
            }
          }
          for (const [key, part] of reasoningParts) {
            if (part.turnId !== turnId || part.nativeItemId !== item.id) continue;
            const finalText = item[part.stream]?.[part.index];
            yield* reasoningDeltas.complete({
              turnId,
              itemId: key,
              ...(finalText ? { finalText } : {}),
              emitEmpty: false,
            });
            reasoningParts.delete(key);
          }
        });

        const agentMessageDeltas = yield* makeProviderTextDeltaCoalescer({
          flushIntervalMs: CODEX_ASSISTANT_DELTA_FLUSH_INTERVAL_MS,
          emit:
            /* Provider events include streaming deltas; avoid a span for each update. */
            Effect.fnUntraced(function* (update) {
              const context = yield* awaitActiveTurn(update.turnId);
              if (context === undefined) {
                return;
              }
              const finalAnswerItem = context.finalAnswerItemIds.has(update.itemId);
              if (finalAnswerItem && !update.discarded) {
                if (update.completed) {
                  if (isDuplicateFinalAnswer(context, update.itemId, update.text)) return;
                } else if (
                  context.messagePhases.get(update.itemId) === "final_answer" &&
                  (context.completedFinalAnswerTexts.size > 0 ||
                    context.finalAnswerItemIds.values().next().value !== update.itemId)
                ) {
                  return;
                }
              }
              const message = {
                id: update.itemId,
                text: update.text,
                ...(update.discarded ? { discarded: true } : {}),
                interrupted:
                  update.interrupted ||
                  (update.completed &&
                    (yield* Ref.get(terminalizedNonCompletedNativeTurns)).has(update.turnId)),
              };
              const artifacts = yield* buildAgentMessageArtifacts(
                context,
                message,
                update.completed,
              );
              yield* emitProviderEvent({
                type: "node.updated",
                driver: CODEX_PROVIDER,
                node: artifacts.node,
              });
              if (update.completed && !update.discarded) {
                yield* emitProviderEvent({
                  type: "message.updated",
                  driver: CODEX_PROVIDER,
                  message: artifacts.message,
                });
              }
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: artifacts.turnItem,
              });
              if (finalAnswerItem && update.completed && !update.discarded && !update.interrupted) {
                imageTurn(update.turnId).answer = message;
                context.completedFinalAnswerTexts.add(update.text);
              }
            }),
        });

        const markSteerRecorded = Effect.fn("CodexAdapter.markSteerRecorded")(function* (
          context: ActiveCodexTurnContext,
          clientId: string | null | undefined,
        ) {
          const updates = recordCodexSteers(context, clientId);
          if (updates.some((update) => update.atPromptStart)) {
            // Codex can start the next prompt without completing the streamed answer. Close it
            // before placing the steer, and only deduplicate retries within the same prompt.
            yield* agentMessageDeltas.flushTurn(context.nativeTurnId, (id) => {
              if (context.asyncMessageIds.has(id)) return "skip";
              return id === context.latestAgentMessageId ? "interrupt" : "discard";
            });
            delete context.latestAgentMessageId;
            context.finalAnswerItemIds.clear();
            context.completedFinalAnswerTexts.clear();
          }
          yield* Effect.forEach(updates, emitProviderEvent, { discard: true });
        });

        const emitSubagentUserMessage =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            context: ActiveCodexTurnContext,
            item: Extract<CodexSchema.V2ThreadItem, { type: "userMessage" }>,
            nativeStartedAt?: DateTime.Utc,
          ) {
            if (context.subagent === null || context.providerTurnOrdinal === 1) {
              return false;
            }
            const text = codexUserMessageText(item.content);
            if (text.length === 0) {
              return false;
            }
            const { ordinal, startedAt } = yield* resolveItemPosition(
              context,
              item.id,
              nativeStartedAt,
            );
            const artifacts = makeSubagentConversationArtifacts({
              senderThreadId: context.subagent.parentContext.projectionThreadId,
              messageId: idAllocator.derive.messageFromProviderItem({
                driver: CODEX_PROVIDER,
                nativeItemId: item.id,
              }),
              turnItemId: idAllocator.derive.turnItemFromProviderItem({
                driver: CODEX_PROVIDER,
                nativeItemId: item.id,
              }),
              threadId: context.projectionThreadId,
              rootNodeId: context.rootNodeId,
              providerThreadId: context.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: codexNativeItemRef(item.id),
              role: "user",
              text,
              ordinal,
              now: startedAt,
            });
            yield* emitProviderEvent({
              type: "message.updated",
              driver: CODEX_PROVIDER,
              message: artifacts.message,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: artifacts.turnItem,
            });
            return true;
          });

        const buildCommandExecutionArtifacts = Effect.fn(
          "CodexAdapter.buildCommandExecutionArtifacts",
        )(function* (
          context: ActiveCodexTurnContext,
          item: Extract<CodexSchema.V2ThreadItem, { type: "commandExecution" }>,
        ) {
          const updatedAt = yield* DateTime.now;
          const status = codexItemStatus(item.status);
          const completedAt = status.completed ? updatedAt : null;
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId: item.id,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId: item.id,
          });
          const { ordinal, startedAt } = yield* resolveItemPosition(context, item.id);
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: context.projectionThreadId,
            runId: context.projectionRunId,
            parentNodeId: context.itemParentNodeId,
            rootNodeId: context.rootNodeId,
            kind: "tool_call",
            status: status.node,
            countsForRun: false,
            providerThreadId: context.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeItemRef: codexNativeItemRef(item.id),
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt,
            completedAt,
          };
          const declined = item.status === "declined";
          const autoReviewDenial = declined ? context.autoReviewDenials?.get(item.id) : undefined;
          if (declined) context.autoReviewDenials?.delete(item.id);
          const output =
            autoReviewDenial !== undefined && !item.aggregatedOutput
              ? autoReviewDenial
              : item.aggregatedOutput;
          const turnItem: OrchestrationV2TurnItem = {
            id: turnItemId,
            threadId: context.projectionThreadId,
            runId: context.projectionRunId,
            nodeId,
            providerThreadId: context.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeItemRef: codexNativeItemRef(item.id),
            parentItemId: null,
            ordinal,
            status: status.turnItem,
            title: null,
            startedAt,
            completedAt,
            updatedAt,
            ...(declined ? { toolNonExecutionKind: "declined" } : {}),
            type: "command_execution",
            input: item.command,
            ...(output === null || output === undefined ? {} : { output }),
            ...(item.exitCode === null || item.exitCode === undefined
              ? {}
              : { exitCode: item.exitCode }),
            // Matches the continuation offered when it completes after the turn.
            ...(context.subagent === null && continuationRequests !== undefined
              ? { completionWake: "always" as const }
              : {}),
          };
          return { node, turnItem };
        });

        const buildFileChangeArtifacts = Effect.fn("CodexAdapter.buildFileChangeArtifacts")(
          function* (
            context: ActiveCodexTurnContext,
            item: Extract<CodexSchema.V2ThreadItem, { type: "fileChange" }>,
            override?: {
              readonly status: "cancelled" | "interrupted" | "failed";
              readonly updatedAt: DateTime.Utc;
            },
          ) {
            const firstChange = item.changes[0];
            if (firstChange === undefined) {
              return null;
            }

            const updatedAt = override?.updatedAt ?? (yield* DateTime.now);
            const status =
              override !== undefined
                ? {
                    completed: true,
                    node: override.status,
                    turnItem: override.status,
                  }
                : codexItemStatus(item.status);
            const completedAt = status.completed ? updatedAt : null;
            const nodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: item.id,
            });
            const turnItemId = idAllocator.derive.turnItemFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: item.id,
            });
            const { ordinal, startedAt } = yield* resolveItemPosition(context, item.id);
            const node: OrchestrationV2ExecutionNode = {
              id: nodeId,
              threadId: context.projectionThreadId,
              runId: context.projectionRunId,
              parentNodeId: context.itemParentNodeId,
              rootNodeId: context.rootNodeId,
              kind: "tool_call",
              status: status.node,
              countsForRun: false,
              providerThreadId: context.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: codexNativeItemRef(item.id),
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt,
              completedAt,
            };
            const turnItem: OrchestrationV2TurnItem = {
              id: turnItemId,
              threadId: context.projectionThreadId,
              runId: context.projectionRunId,
              nodeId,
              providerThreadId: context.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: codexNativeItemRef(item.id),
              parentItemId: null,
              ordinal,
              status: status.turnItem,
              title: null,
              startedAt,
              completedAt,
              updatedAt,
              ...(item.status === "declined"
                ? { toolNonExecutionKind: "declined" }
                : override?.status === "interrupted" &&
                    context.stoppedAwaitingApprovalItemIds?.has(item.id) === true
                  ? { toolNonExecutionKind: TOOL_STOPPED_AWAITING_APPROVAL }
                  : {}),
              type: "file_change",
              fileName: firstChange.path,
              // A lone added or deleted file's contents can themselves look like a patch.
              diffStr:
                item.changes.length > 1 ||
                (firstChange.kind.type !== "update" && firstChange.diff.length > 0) ||
                (firstChange.kind.type === "update" && Boolean(firstChange.kind.move_path))
                  ? codexFileChangePatch(item.changes)
                  : firstChange.diff,
              changes: item.changes.map((change) => {
                const movePath = change.kind.type === "update" ? change.kind.move_path : undefined;
                return movePath
                  ? { operation: change.kind.type, path: movePath, oldPath: change.path }
                  : { operation: change.kind.type, path: change.path };
              }),
            };
            return { node, turnItem };
          },
        );

        const emitFileChangeArtifacts = Effect.fnUntraced(function* (
          context: ActiveCodexTurnContext,
          item: Extract<CodexSchema.V2ThreadItem, { type: "fileChange" }>,
          override?: {
            readonly status: "cancelled" | "interrupted" | "failed";
            readonly updatedAt: DateTime.Utc;
          },
        ) {
          const artifacts = yield* buildFileChangeArtifacts(context, item, override);
          if (artifacts === null) return;
          yield* emitProviderEvent({
            type: "node.updated",
            driver: CODEX_PROVIDER,
            node: artifacts.node,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CODEX_PROVIDER,
            turnItem: artifacts.turnItem,
          });
        });

        const buildWebSearchArtifacts = Effect.fn("CodexAdapter.buildWebSearchArtifacts")(
          function* (input: {
            readonly context: ActiveCodexTurnContext;
            readonly item: CodexWebSearchItem;
            readonly status: "running" | "completed" | "cancelled" | "failed" | "interrupted";
            readonly updatedAt?: DateTime.Utc;
          }) {
            const updatedAt = input.updatedAt ?? (yield* DateTime.now);
            const completedAt = input.status === "running" ? null : updatedAt;
            const nodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: input.item.id,
            });
            const turnItemId = idAllocator.derive.turnItemFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: input.item.id,
            });
            const { ordinal, startedAt } = yield* resolveItemPosition(input.context, input.item.id);
            const patterns = webSearchPatterns(input.item);
            const { status } = input;
            const node: OrchestrationV2ExecutionNode = {
              id: nodeId,
              threadId: input.context.projectionThreadId,
              runId: input.context.projectionRunId,
              parentNodeId: input.context.itemParentNodeId,
              rootNodeId: input.context.rootNodeId,
              kind: "tool_call",
              status,
              countsForRun: false,
              providerThreadId: input.context.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef: codexNativeItemRef(input.item.id),
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt,
              completedAt,
            };
            const turnItem: OrchestrationV2TurnItem = {
              id: turnItemId,
              threadId: input.context.projectionThreadId,
              runId: input.context.projectionRunId,
              nodeId,
              providerThreadId: input.context.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef: codexNativeItemRef(input.item.id),
              parentItemId: null,
              ordinal,
              status,
              title: null,
              startedAt,
              completedAt,
              updatedAt,
              type: "web_search",
              ...(patterns.length === 0 ? {} : { patterns: [...patterns] }),
            };
            return { node, turnItem };
          },
        );

        const buildDynamicToolArtifacts = Effect.fn("CodexAdapter.buildDynamicToolArtifacts")(
          function* (context: ActiveCodexTurnContext, item: CodexDynamicToolItem) {
            const updatedAt = yield* DateTime.now;
            const status = codexItemStatus(item.status);
            const completedAt = status.completed ? updatedAt : null;
            const nodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: item.id,
            });
            const turnItemId = idAllocator.derive.turnItemFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: item.id,
            });
            const { ordinal, startedAt } = yield* resolveItemPosition(context, item.id);
            const projection = yield* projectCodexDynamicToolItem(item).pipe(
              Effect.provideService(Digest.Digest, digest),
            );
            const node: OrchestrationV2ExecutionNode = {
              id: nodeId,
              threadId: context.projectionThreadId,
              runId: context.projectionRunId,
              parentNodeId: context.itemParentNodeId,
              rootNodeId: context.rootNodeId,
              kind: "tool_call",
              status: status.node,
              countsForRun: false,
              providerThreadId: context.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: codexNativeItemRef(item.id),
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt,
              completedAt,
            };
            const turnItem: OrchestrationV2TurnItem = {
              id: turnItemId,
              threadId: context.projectionThreadId,
              runId: context.projectionRunId,
              nodeId,
              providerThreadId: context.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: codexNativeItemRef(item.id),
              parentItemId: null,
              ordinal,
              title: projection.title ?? null,
              startedAt,
              completedAt,
              updatedAt,
              type: "dynamic_tool",
              ...projection,
            };
            return { node, turnItem };
          },
        );

        const emitImageGenerationItem = Effect.fn("CodexAdapter.emitImageGenerationItem")(
          function* (
            context: ActiveCodexTurnContext,
            item: Extract<CodexSchema.V2ThreadItem, { type: "imageGeneration" }>,
            completed: boolean,
          ) {
            const cancelled = completed && item.status === "cancelled";
            const failed = item.status === "failed" || item.failure != null;
            const artifacts = yield* buildDynamicToolArtifacts(context, {
              type: "dynamicToolCall",
              id: item.id,
              namespace: "image_gen",
              tool: "imagegen",
              status: completed ? (failed ? "failed" : "completed") : "inProgress",
              arguments: {
                ...(item.revisedPrompt == null ? {} : { prompt: item.revisedPrompt }),
                ...(item.transparentBackground == null
                  ? {}
                  : { transparent_background: item.transparentBackground }),
              },
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: { ...artifacts.node, ...(cancelled ? { status: "cancelled" } : {}) },
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: {
                ...artifacts.turnItem,
                title: "Generate image",
                ...(cancelled ? { status: "cancelled" } : {}),
                ...(completed
                  ? {
                      output: {
                        status: item.status,
                        ...(item.savedPath == null ? {} : { savedPath: item.savedPath }),
                        ...(item.failure == null ? {} : { failure: item.failure }),
                      },
                    }
                  : {}),
              },
            });
          },
        );

        /**
         * The item stays running until then, which keeps the run's event
         * ingestion open past turn/completed; it runs off the notification
         * reader so a slow server cannot stall other events.
         */
        const captureMcpResult = Effect.fn("CodexAdapter.captureMcpResult")(function* (
          context: ActiveCodexTurnContext,
          nativeTurnId: string,
          item: Extract<CodexDynamicToolItem, { readonly type: "mcpToolCall" }>,
          resource: string | CodexSoundClip,
        ) {
          // Registered before it can run, so a turn ending right away sees it.
          const started = yield* Deferred.make<void>();
          const fiber = yield* Deferred.await(started).pipe(
            Effect.andThen(captureMcpResultItem(context, nativeTurnId, item, resource)),
            Effect.onError(() => takePendingMcpCapture(nativeTurnId, item.id)),
            Effect.forkIn(scope, { startImmediately: true }),
          );
          yield* Ref.update(pendingMcpCaptures, (current) => {
            const updated = new Map(current);
            updated.set(
              nativeTurnId,
              new Map(current.get(nativeTurnId) ?? []).set(item.id, { item, fiber }),
            );
            return updated;
          });
          yield* clearRunningDynamicTool(nativeTurnId, item.id);
          yield* Deferred.succeed(started, undefined);
        });

        const captureMcpResultItem = (
          context: ActiveCodexTurnContext,
          nativeTurnId: string,
          item: Extract<CodexDynamicToolItem, { readonly type: "mcpToolCall" }>,
          resource: string | CodexSoundClip,
        ) =>
          // Only reads and storage are cancellable; remove partial writes. Once stored, attach the file or delete it if the item settled.
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const audio =
                typeof resource === "string"
                  ? undefined
                  : yield* restore(
                      saveCodexSound(
                        resource,
                        serverConfig.attachmentsDir,
                        context.projectionThreadId,
                      ).pipe(
                        Effect.provideService(FileSystem.FileSystem, fileSystem),
                        Effect.provide(FetchHttpClient.layer),
                      ),
                    );
              const reference =
                typeof resource === "string" && item.result != null && item.error == null
                  ? yield* restore(
                      getNativeThreadId(context.providerThread).pipe(
                        Effect.flatMap((threadId) =>
                          client.request("mcpServer/resource/read", {
                            threadId,
                            server: item.server,
                            uri: resource,
                          }),
                        ),
                        Effect.timeout(MCP_APP_CAPTURE_TIMEOUT),
                        Effect.flatMap((response) =>
                          snapshotMcpApp({
                            attachmentsDir: serverConfig.attachmentsDir,
                            threadId: context.projectionThreadId,
                            server: item.server,
                            tool: item.tool,
                            resourceUri: resource,
                            contents: response.contents,
                          }),
                        ),
                        Effect.provideService(FileSystem.FileSystem, fileSystem),
                        // Convert failures and defects to plain tool rows; only interruption ends the capture fiber.
                        Effect.catchCauseIf(
                          (cause) => !Cause.hasInterruptsOnly(cause),
                          (cause) =>
                            Effect.logWarning(
                              "Failed to capture an MCP app; showing a plain tool row.",
                              {
                                server: item.server,
                                tool: item.tool,
                                resourceUri: resource,
                                cause,
                              },
                            ).pipe(Effect.as(undefined)),
                        ),
                        Effect.orDie,
                      ),
                    )
                  : undefined;
              const artifacts = yield* buildDynamicToolArtifacts(
                context,
                typeof resource !== "string" && !audio
                  ? codexSoundDeliveryFailure(item, "save")
                  : item,
              );
              const turnItem =
                reference === undefined || artifacts.turnItem.type !== "dynamic_tool"
                  ? artifacts.turnItem
                  : {
                      ...artifacts.turnItem,
                      output: {
                        [MCP_APP_OUTPUT_KEY]: reference,
                        result:
                          item.status === "failed"
                            ? { ...item.result, isError: true }
                            : item.result,
                      },
                    };
              const clip =
                audio &&
                (yield* buildAgentMessageArtifacts(
                  context,
                  {
                    id: `generated-audio-message:${item.id}`,
                    text: generatedMediaEmbed(audio.path, audio.attachment.name),
                    attachments: [audio.attachment],
                  },
                  true,
                ));
              if (
                !(yield* takePendingMcpCapture(
                  nativeTurnId,
                  item.id,
                  {
                    node: artifacts.node,
                    turnItem,
                  },
                  clip,
                ))
              ) {
                const attachmentId = reference?.attachmentId;
                if (attachmentId !== undefined) {
                  const filePath = resolveAttachmentPathById({
                    attachmentsDir: serverConfig.attachmentsDir,
                    attachmentId,
                  });
                  if (filePath !== null) {
                    yield* fileSystem.remove(filePath, { force: true }).pipe(Effect.ignore);
                  }
                }
                return;
              }
              audio?.keep();
              if ((yield* Ref.get(settledTurns)).has(nativeTurnId)) {
                yield* releaseSettledTurnIfIdle(nativeTurnId);
              }
            }),
          ).pipe(Effect.scoped);

        const terminalizeMcpCaptures = Effect.fn("CodexAdapter.terminalizeMcpCaptures")(function* (
          context: ActiveCodexTurnContext,
          nativeTurnId: string,
        ) {
          const captures = (yield* Ref.get(pendingMcpCaptures)).get(nativeTurnId);
          if (captures === undefined) return;
          for (const { item, fiber } of captures.values()) {
            const artifacts = yield* buildDynamicToolArtifacts(
              context,
              isCodexSoundTool(item) ? codexSoundDeliveryFailure(item, "turn-ended") : item,
            );
            if (yield* takePendingMcpCapture(nativeTurnId, item.id, artifacts)) {
              yield* Fiber.interrupt(fiber);
            }
          }
        });

        // The plan coalescer builds these artifacts on every streamed update.
        const buildProposedPlanArtifacts = Effect.fnUntraced(function* (input: {
          readonly context: ActiveCodexTurnContext;
          readonly nativeItemId: string;
          readonly status: OrchestrationV2PlanArtifact["status"];
          readonly markdown: string;
          readonly completed?: boolean;
          readonly interrupted?: boolean;
        }) {
          const updatedAt = yield* DateTime.now;
          const ended = input.completed === true || input.interrupted === true;
          const lifecycle =
            input.interrupted === true ? "interrupted" : ended ? "completed" : "running";
          const completedAt = ended ? updatedAt : null;
          const planId = yield* resolvePlanId(input.context, input.nativeItemId);
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId: input.nativeItemId,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId: input.nativeItemId,
          });
          const { ordinal, startedAt } = yield* resolveItemPosition(
            input.context,
            input.nativeItemId,
          );
          const plan: OrchestrationV2PlanArtifact = {
            id: planId,
            threadId: input.context.projectionThreadId,
            runId: input.context.projectionRunId,
            nodeId,
            kind: "proposed_plan",
            status: input.status,
            markdown: input.markdown,
          };
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: input.context.projectionThreadId,
            runId: input.context.projectionRunId,
            parentNodeId: input.context.itemParentNodeId,
            rootNodeId: input.context.rootNodeId,
            kind: "plan",
            status: lifecycle,
            countsForRun: false,
            providerThreadId: input.context.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef: codexNativeItemRef(input.nativeItemId),
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt,
            completedAt,
          };
          const turnItem: OrchestrationV2TurnItem = {
            id: turnItemId,
            threadId: input.context.projectionThreadId,
            runId: input.context.projectionRunId,
            nodeId,
            providerThreadId: input.context.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef: codexNativeItemRef(input.nativeItemId),
            parentItemId: null,
            ordinal,
            status: lifecycle,
            title: null,
            startedAt,
            completedAt,
            updatedAt,
            type: "proposed_plan",
            planId,
            markdown: input.markdown,
            streaming: !ended,
          };
          return { node, plan, turnItem };
        });

        const planDeltas = yield* makeProviderTextDeltaCoalescer({
          flushIntervalMs: CODEX_PLAN_DELTA_FLUSH_INTERVAL_MS,
          emit:
            /* Provider events include streaming deltas; avoid a span for each update. */
            Effect.fnUntraced(function* (update) {
              const resolved = yield* resolveItemEventContext(update.turnId);
              if (resolved === undefined) return;
              const interrupted = (yield* Ref.get(terminalizedNonCompletedNativeTurns)).has(
                update.turnId,
              );
              const artifacts = yield* buildProposedPlanArtifacts({
                context: resolved.context,
                nativeItemId: update.itemId,
                // A finished proposal stays active until Implement consumes it.
                status: "active",
                markdown: update.text,
                completed: update.completed && !interrupted,
                interrupted: update.completed && interrupted,
              });
              yield* emitProviderEvent({
                type: "node.updated",
                driver: CODEX_PROVIDER,
                node: artifacts.node,
              });
              yield* emitProviderEvent({
                type: "plan.updated",
                driver: CODEX_PROVIDER,
                plan: artifacts.plan,
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: artifacts.turnItem,
              });
            }, Effect.orDie),
        });

        const buildTodoListArtifacts = Effect.fn("CodexAdapter.buildTodoListArtifacts")(
          function* (input: {
            readonly context: ActiveCodexTurnContext;
            readonly nativeItemId: string;
            readonly status: OrchestrationV2PlanArtifact["status"];
            readonly steps: ReadonlyArray<OrchestrationV2PlanStep>;
            readonly explanation?: string;
            readonly completed?: boolean;
          }) {
            const updatedAt = yield* DateTime.now;
            const completedAt = input.completed === true ? updatedAt : null;
            const planId = yield* resolvePlanId(input.context, input.nativeItemId);
            const nodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: input.nativeItemId,
            });
            const turnItemId = idAllocator.derive.turnItemFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: input.nativeItemId,
            });
            const { ordinal, startedAt } = yield* resolveItemPosition(
              input.context,
              input.nativeItemId,
            );
            const plan: OrchestrationV2PlanArtifact = {
              id: planId,
              threadId: input.context.projectionThreadId,
              runId: input.context.projectionRunId,
              nodeId,
              kind: "todo_list",
              status: input.status,
              steps: [...input.steps],
              ...(input.explanation === undefined ? {} : { explanation: input.explanation }),
            };
            const node: OrchestrationV2ExecutionNode = {
              id: nodeId,
              threadId: input.context.projectionThreadId,
              runId: input.context.projectionRunId,
              parentNodeId: input.context.itemParentNodeId,
              rootNodeId: input.context.rootNodeId,
              kind: "todo_list",
              status: input.completed === true ? "completed" : "running",
              countsForRun: false,
              providerThreadId: input.context.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef: codexNativeItemRef(input.nativeItemId),
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt,
              completedAt,
            };
            const turnItem: OrchestrationV2TurnItem = {
              id: turnItemId,
              threadId: input.context.projectionThreadId,
              runId: input.context.projectionRunId,
              nodeId,
              providerThreadId: input.context.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef: codexNativeItemRef(input.nativeItemId),
              parentItemId: null,
              ordinal,
              status: input.completed === true ? "completed" : "running",
              title: null,
              startedAt,
              completedAt,
              updatedAt,
              type: "todo_list",
              planId,
              steps: [...input.steps],
              ...(input.explanation === undefined ? {} : { explanation: input.explanation }),
            };
            return { node, plan, turnItem };
          },
        );

        const buildApprovalRequestArtifacts = Effect.fn(
          "CodexAdapter.buildApprovalRequestArtifacts",
        )(function* (input: {
          readonly context: ActiveCodexTurnContext;
          readonly nativeItemId: string;
          readonly nativeRequestId: string;
          readonly requestKind: ProviderRequestKind;
          readonly prompt?: string | null;
          readonly reason?: string | null | undefined;
          readonly appName?: string;
          readonly pushHooks?: ProviderApprovalPushHooks | undefined;
          readonly options?: ReadonlyArray<ProviderApprovalOption>;
        }) {
          const createdAt = yield* DateTime.now;
          const reason = trimText(input.reason);
          const { owner, subagent } = rootCodexTurn(input.context);
          const parentNodeId =
            subagent?.subagentNodeId ??
            idAllocator.derive.nodeFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId: input.nativeItemId,
            });
          const ordinal = yield* resolveItemOrdinal(
            owner,
            `${input.nativeItemId}:approval:${input.nativeRequestId}`,
          );
          const requestId = yield* idAllocator.allocate.runtimeRequest({
            driver: CODEX_PROVIDER,
            providerTurnId: owner.providerTurnId,
            nativeRequestId: input.nativeRequestId,
          });
          const nodeId = idAllocator.derive.approvalNode({ requestId });
          const providerSessionId = owner.input.providerThread.providerSessionId;
          if (providerSessionId === null) {
            return yield* toProtocolError(
              `Provider thread ${owner.providerThread.id} is missing a provider session id.`,
            );
          }
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: owner.projectionThreadId,
            runId: owner.projectionRunId,
            parentNodeId,
            rootNodeId: owner.rootNodeId,
            kind: "approval_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: owner.providerThread.id,
            providerTurnId: owner.providerTurnId,
            nativeItemRef: codexNativeItemRef(input.nativeItemId),
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: createdAt,
            completedAt: null,
          };
          const request: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: owner.providerTurnId,
            nativeRequestRef: {
              driver: CODEX_PROVIDER,
              nativeId: input.nativeRequestId,
              strength: "strong",
            },
            kind: input.requestKind,
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId,
            },
            createdAt,
            resolvedAt: null,
          };
          const turnItem: OrchestrationV2TurnItem = {
            id: idAllocator.derive.approvalTurnItem({ requestId }),
            threadId: owner.projectionThreadId,
            runId: owner.projectionRunId,
            nodeId,
            providerThreadId: owner.providerThread.id,
            providerTurnId: owner.providerTurnId,
            nativeItemRef: codexNativeItemRef(input.nativeItemId),
            parentItemId: null,
            ordinal,
            status: "waiting",
            title: null,
            startedAt: createdAt,
            completedAt: null,
            updatedAt: createdAt,
            type: "approval_request",
            requestId,
            requestKind: input.requestKind,
            ...(input.prompt === null || input.prompt === undefined
              ? {}
              : { prompt: input.prompt }),
            ...(reason === undefined ? {} : { reason }),
            ...(input.appName === undefined ? {} : { appName: input.appName }),
            ...(input.pushHooks === undefined ? {} : { pushHooks: input.pushHooks }),
            ...(input.options === undefined ? {} : { options: input.options }),
          };
          return { node, request, turnItem };
        });

        const buildUserInputRequestArtifacts = Effect.fn(
          "CodexAdapter.buildUserInputRequestArtifacts",
        )(function* (input: {
          readonly context: ActiveCodexTurnContext;
          readonly nativeItemId: string;
          readonly nativeRequestId: string;
          readonly questions: ReadonlyArray<CodexSchema.ToolRequestUserInputQuestion>;
          readonly responseMode?: "message";
        }) {
          const createdAt = yield* DateTime.now;
          const requestId = yield* idAllocator.allocate.runtimeRequest({
            driver: CODEX_PROVIDER,
            providerTurnId: input.context.providerTurnId,
            nativeRequestId: input.nativeRequestId,
          });
          const providerSessionId = input.context.input.providerThread.providerSessionId;
          if (providerSessionId === null) {
            return yield* toProtocolError(
              `Provider thread ${input.context.providerThread.id} is missing a provider session id.`,
            );
          }
          const nativeQuestionIds = new Map(
            input.questions.map((question, index) => [
              nonEmptyText(question.id, `question-${index + 1}`),
              question.id,
            ]),
          );
          const questions = input.questions.map((question, index) => ({
            id: nonEmptyText(question.id, `question-${index + 1}`),
            header: nonEmptyText(question.header, "Question"),
            question: nonEmptyText(question.question, "Choose an answer."),
            options:
              question.options?.map((option, optionIndex) => ({
                label: nonEmptyText(option.label, `Option ${optionIndex + 1}`),
                description: nonEmptyText(option.description, option.label),
              })) ?? [],
          }));
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId: input.nativeItemId,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId: input.nativeItemId,
          });
          const ordinal = yield* resolveItemOrdinal(input.context, input.nativeItemId);
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: input.context.projectionThreadId,
            runId: input.context.projectionRunId,
            parentNodeId: input.context.itemParentNodeId,
            rootNodeId: input.context.rootNodeId,
            kind: "user_input_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: input.context.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef: codexNativeItemRef(input.nativeItemId),
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: createdAt,
            completedAt: null,
          };
          const request: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: input.context.providerTurnId,
            nativeRequestRef: {
              driver: CODEX_PROVIDER,
              nativeId: input.nativeRequestId,
              strength: "strong",
            },
            kind: "user_input",
            status: "pending",
            responseCapability:
              input.responseMode === "message"
                ? { type: "message" }
                : { type: "live", providerSessionId },
            createdAt,
            resolvedAt: null,
          };
          const turnItem: OrchestrationV2TurnItem = {
            id: turnItemId,
            threadId: input.context.projectionThreadId,
            runId: input.context.projectionRunId,
            nodeId,
            providerThreadId: input.context.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef: codexNativeItemRef(input.nativeItemId),
            parentItemId: null,
            ordinal,
            status: "waiting",
            title: null,
            startedAt: createdAt,
            completedAt: null,
            updatedAt: createdAt,
            type: "user_input_request",
            requestId,
            questions,
            ...(input.responseMode === undefined ? {} : { responseMode: input.responseMode }),
          };
          return { node, request, turnItem, nativeQuestionIds };
        });

        const cancelUserInput = Effect.fn("CodexAdapter.cancelUserInput")(function* (
          pending: Extract<PendingCodexRuntimeRequest, { readonly type: "user_input" }>,
        ) {
          if (!(yield* Deferred.succeed(pending.answers, "cancel"))) return;
          const now = yield* DateTime.now;
          yield* emitProviderEvent({
            type: "runtime_request.updated",
            driver: CODEX_PROVIDER,
            threadId: pending.node.threadId,
            runtimeRequest: { ...pending.request, status: "cancelled", resolvedAt: now },
          });
          yield* emitProviderEvent({
            type: "node.updated",
            driver: CODEX_PROVIDER,
            node: { ...pending.node, status: "cancelled", completedAt: now },
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CODEX_PROVIDER,
            turnItem: {
              ...pending.turnItem,
              status: "cancelled",
              completedAt: now,
              updatedAt: now,
            },
          });
        });

        const awaitUserInputAnswers = Effect.fn("CodexAdapter.awaitUserInputAnswers")(function* (
          artifacts: Omit<
            Effect.Success<ReturnType<typeof buildUserInputRequestArtifacts>>,
            "nativeQuestionIds"
          >,
        ) {
          const pending = {
            ...artifacts,
            type: "user_input" as const,
            answers: yield* Deferred.make<ProviderUserInputAnswers | "cancel" | "decline", never>(),
          };
          yield* Ref.update(pendingRuntimeRequests, (current) => {
            const updated = new Map(current);
            updated.set(String(artifacts.request.id), pending);
            return updated;
          });
          yield* emitProviderEvent({
            type: "node.updated",
            driver: CODEX_PROVIDER,
            node: artifacts.node,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CODEX_PROVIDER,
            turnItem: artifacts.turnItem,
          });
          yield* emitProviderEvent({
            type: "runtime_request.updated",
            driver: CODEX_PROVIDER,
            threadId: artifacts.node.threadId,
            runtimeRequest: artifacts.request,
          });

          return yield* Deferred.await(pending.answers).pipe(
            Effect.interruptible,
            // Codex can resolve the request itself, which interrupts this handler.
            Effect.onInterrupt(() => cancelUserInput(pending)),
            Effect.ensuring(
              Ref.update(pendingRuntimeRequests, (current) => {
                const updated = new Map(current);
                updated.delete(String(artifacts.request.id));
                return updated;
              }),
            ),
          );
        }, Effect.uninterruptible);

        yield* client.handleServerNotification("item/agentMessage/delta", (payload) =>
          Effect.gen(function* () {
            if (payload.delta.length === 0) return;
            const context = (yield* Ref.get(activeTurns)).get(payload.turnId);
            if (context !== undefined) {
              yield* completeProviderRetry(context, yield* DateTime.now);
              // Whitespace alone shows nothing, so it must not supersede a reply that showed text.
              if (!context.asyncMessageIds.has(payload.itemId) && payload.delta.trim().length > 0) {
                context.latestAgentMessageId = payload.itemId;
              }
            }
            yield* agentMessageDeltas.append({
              turnId: payload.turnId,
              itemId: payload.itemId,
              delta: payload.delta,
            });
          }),
        );

        yield* client.handleServerNotification("item/commandExecution/outputDelta", (payload) =>
          Effect.gen(function* () {
            // Background commands emit deltas after settlement; item/started already registered their turn.
            const context =
              (yield* Ref.get(activeTurns)).get(payload.turnId) ??
              (yield* Ref.get(settledTurns)).get(payload.turnId);
            if (context === undefined) return;
            yield* emitProviderEvent({
              type: "command_output.delta",
              driver: CODEX_PROVIDER,
              threadId: context.projectionThreadId,
              itemId: idAllocator.derive.turnItemFromProviderItem({
                driver: CODEX_PROVIDER,
                nativeItemId: payload.itemId,
              }),
              chunk: payload.delta,
            });
          }),
        );

        yield* client.handleServerNotification("item/reasoning/summaryTextDelta", (payload) =>
          appendReasoning(payload, "summary", payload.summaryIndex),
        );
        yield* client.handleServerNotification("item/reasoning/textDelta", (payload) =>
          appendReasoning(payload, "content", payload.contentIndex),
        );

        yield* client.handleServerNotification("item/plan/delta", (payload) =>
          Effect.gen(function* () {
            if (payload.delta.length === 0) return;
            const context = yield* awaitActiveTurn(payload.turnId);
            if (context === undefined) {
              return;
            }
            yield* completeProviderRetry(context, yield* DateTime.now);
            yield* planDeltas.append({
              turnId: payload.turnId,
              itemId: payload.itemId,
              delta: payload.delta,
            });
          }).pipe(Effect.orDie),
        );

        yield* client.handleServerNotification("turn/plan/updated", (payload) =>
          Effect.gen(function* () {
            const context = yield* awaitActiveTurn(payload.turnId);
            if (context === undefined) {
              return;
            }
            const explanation = trimText(payload.explanation);
            if (payload.plan.length > 0 || explanation !== undefined) {
              yield* completeProviderRetry(context, yield* DateTime.now);
            }
            const steps = payload.plan.map((step, index) => ({
              id: `step-${index + 1}`,
              text: nonEmptyText(step.step, `Step ${index + 1}`),
              status: codexPlanStepStatus(step.status),
            }));
            const artifacts = yield* buildTodoListArtifacts({
              context,
              nativeItemId: `turn-plan:${payload.turnId}`,
              status: "active",
              // Each update is a complete snapshot; nothing later completes the item.
              completed: true,
              ...(explanation === undefined ? {} : { explanation }),
              steps,
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: artifacts.node,
            });
            yield* emitProviderEvent({
              type: "plan.updated",
              driver: CODEX_PROVIDER,
              plan: artifacts.plan,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: artifacts.turnItem,
            });
          }).pipe(Effect.orDie),
        );

        yield* client.handleServerNotification("account/rateLimits/updated", (payload) =>
          Effect.gen(function* () {
            const previous = yield* Ref.getAndUpdate(rateLimitSnapshot, (previous) =>
              mergeCodexRateLimits(previous, payload.rateLimits),
            );
            const snapshot = yield* Ref.get(rateLimitSnapshot);
            for (const item of (yield* Ref.get(limitedTurnItems)).values()) {
              const resetAt = failureResetAt(item.failure, snapshot);
              if (resetAt === null || item.failure.resetAt != null) continue;
              const updated = {
                ...item,
                updatedAt: yield* DateTime.now,
                failure: { ...item.failure, resetAt },
              };
              yield* Ref.update(limitedTurnItems, (current) =>
                new Map(current).set(item.providerThreadId!, updated),
              );
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: updated,
              });
            }
            const update = codexRateLimitsToUpdate(payload.rateLimits, previous);
            // A running app-server can still report the previous login's allowance.
            if (update && adapterOptions.onUsageLimits && isUsageLoginCurrent()) {
              const checkedAt = DateTime.formatIso(yield* DateTime.now);
              yield* adapterOptions.onUsageLimits({ ...update, checkedAt });
            }
          }).pipe(Effect.orDie),
        );

        // A run's first request can 429 before Codex pushes a codex snapshot.
        const readUsageLimitReset = Effect.gen(function* () {
          const sent = yield* Ref.get(rateLimitSnapshot);
          const response = yield* client
            .request("account/rateLimits/read", null)
            .pipe(Effect.timeout("10 seconds"));
          const read = response.rateLimitsByLimitId?.codex ?? response.rateLimits;
          // A notification that landed during the read is newer than it.
          yield* Ref.update(rateLimitSnapshot, (current) =>
            current === sent ? mergeCodexRateLimits(current, read) : current,
          );
        }).pipe(
          // The terminal waits on this read, so no failure may skip it; interruption ends both.
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterrupts(cause),
            (cause) =>
              Effect.logWarning("orchestration-v2.codex-usage-limit-reset-read-failed", { cause }),
          ),
        );

        yield* client.handleServerNotification("thread/tokenUsage/updated", (payload) =>
          Effect.gen(function* () {
            accumulateCodexTurnTokenUsage(
              usageStateForThread(payload.threadId),
              payload.turnId,
              payload.tokenUsage,
            );
            const context = yield* awaitActiveTurn(payload.turnId);
            if (context === undefined) {
              return;
            }
            const tokenUsage = codexProviderTurnTokenUsage(
              payload.tokenUsage,
              DateTime.formatIso(yield* DateTime.now),
            );
            context.latestContextUsage = tokenUsage;
            yield* emitProviderEvent({
              type: "provider_turn.updated",
              driver: CODEX_PROVIDER,
              threadId: context.projectionThreadId,
              providerTurn: {
                id: context.providerTurnId,
                providerThreadId: context.providerThread.id,
                nodeId: context.providerNodeId,
                runAttemptId: context.subagent === null ? context.input.attemptId : null,
                nativeTurnRef: {
                  driver: CODEX_PROVIDER,
                  nativeId: payload.turnId,
                  strength: "strong",
                },
                ordinal: context.providerTurnOrdinal,
                status: "running",
                startedAt: context.startedAt,
                completedAt: null,
                tokenUsage,
              },
            });
          }).pipe(Effect.orDie),
        );

        yield* client.handleServerNotification("thread/settings/updated", (payload) =>
          Effect.sync(() => reroutedThreads.delete(payload.threadId)).pipe(
            Effect.andThen(
              updateSubagentSelection(
                payload.threadId,
                payload.threadSettings.model,
                payload.threadSettings.effort,
                payload.threadSettings.serviceTier,
              ),
            ),
          ),
        );
        yield* client.handleServerNotification("model/rerouted", (payload) =>
          Effect.sync(() => {
            reroutedTurnModels.set(payload.turnId, payload.toModel);
            reroutedThreads.add(payload.threadId);
          }).pipe(Effect.andThen(updateSubagentSelection(payload.threadId, payload.toModel))),
        );

        yield* client.handleServerNotification("mcpServer/startupStatus/updated", (payload) =>
          Effect.gen(function* () {
            if (payload.threadId == null) return;
            if (
              messagedSubagents.has(payload.threadId) ||
              (yield* Ref.get(subagentThreads)).has(payload.threadId)
            )
              return;
            const starting = startingMcpServers.get(payload.threadId) ?? new Set<string>();
            if (payload.status === "starting") starting.add(payload.name);
            else starting.delete(payload.name);
            const context = yield* findActiveTurnByNativeThreadId(payload.threadId);
            if (starting.size === 0 || context !== undefined)
              startingMcpServers.delete(payload.threadId);
            else startingMcpServers.set(payload.threadId, starting);
            yield* reportStartupPhase();
            if (CODEX_T3_MCP_SERVERS.has(payload.name)) return;
            if (mcpStartupLoads.get(payload.threadId)?.ended) return;
            beginMcpStartupLoad(payload.threadId);
            const pending =
              pendingMcpStartup.get(payload.threadId) ?? new Map<string, boolean | null>();
            if (payload.status !== "failed" && payload.status !== "ready") {
              pending.delete(payload.name);
              if (!pending.size) pendingMcpStartup.delete(payload.threadId);
              return;
            }
            pending.set(
              payload.name,
              payload.status === "failed" ? codexMcpStartupNeedsSignIn(payload) : null,
            );
            pendingMcpStartup.set(payload.threadId, pending);
            yield* reportMcpStartup(payload.threadId);
          }),
        );

        yield* client.handleServerNotification("mcpServer/oauthLogin/completed", (payload) =>
          Effect.suspend(() => {
            const signIn = mcpSignIns.get(payload.name);
            return signIn === undefined
              ? Effect.void
              : Deferred.succeed(signIn.succeeded, payload.success).pipe(Effect.asVoid);
          }),
        );

        yield* client.handleServerNotification("hook/completed", (payload) =>
          Effect.gen(function* () {
            if (payload.turnId == null) return;
            const context = (yield* Ref.get(activeTurns)).get(payload.turnId);
            if (context?.providerThread.nativeThreadRef?.nativeId !== payload.threadId) return;
            const entryText = (kind: string) =>
              payload.run.entries
                .filter((entry) => entry.kind === kind)
                .map((entry) => terminalOutputPlainText(entry.text).trim())
                .filter(Boolean)
                .join("\n");
            const source = payload.run.source === undefined ? "" : ` (${payload.run.source})`;
            const hookLabel = `${payload.run.eventName} hook${source}`;
            const warning = entryText("warning");
            if (warning) {
              // run.id names the handler, not the run, so a hook firing twice in a turn needs its own item.
              const nativeItemId = `hook-warning:${context.providerTurnId}:${payload.run.id}:${context.itemPositions.size}`;
              yield* emitSystemNotice(context, nativeItemId, hookLabel, warning);
            }
            if (payload.run.status !== "stopped") return;
            const reason = entryText("stop");
            if (!reason) return;
            context.hookStopReason = `${hookLabel}: ${reason}`;
          }),
        );

        yield* client.handleServerNotification("turn/started", (payload) =>
          Effect.gen(function* () {
            const context = (yield* Ref.get(activeTurns)).get(payload.turn.id);
            if (context !== undefined) {
              if (context.nativeStartReady !== undefined) {
                yield* Deferred.succeed(context.nativeStartReady, undefined);
              }
              return;
            }
            const orphan = orphanTurns.get(payload.threadId);
            if (orphan !== undefined && orphan.nativeTurnId === undefined) {
              orphan.nativeTurnId = payload.turn.id;
              yield* interruptStalledRetry(payload.threadId, payload.turn.id).pipe(
                Effect.forkIn(scope),
              );
              return;
            }
            if (orphan?.nativeTurnId === payload.turn.id && orphan.onStart !== undefined) {
              const interrupt = orphan.onStart;
              delete orphan.onStart;
              yield* interrupt.pipe(Effect.forkIn(scope));
              return;
            }
            const pendingRootTurn = (yield* Ref.get(pendingRootTurns)).get(payload.threadId);
            // A turn that starts before the run's turn/start is sent is not the run's turn.
            if (pendingRootTurn !== undefined && pendingRootTurn.startSent !== false) {
              yield* registerRootTurn({
                ...pendingRootTurn,
                nativeTurnId: payload.turn.id,
                startedAt: codexTimestamp(payload.turn.startedAt),
              });
              return;
            }
            const goalHold = goalHolds.get(payload.threadId);
            if (goalHold !== undefined) {
              goalHolds.delete(payload.threadId);
              yield* emitProviderEvent({
                type: "provider_turn.updated",
                driver: CODEX_PROVIDER,
                threadId: goalHold.context.projectionThreadId,
                providerTurn: goalHold.completedTurn,
              });
              const next = yield* registerRootTurn({
                turnInput: {
                  ...goalHold.context.input,
                  providerTurnOrdinal: goalHold.context.providerTurnOrdinal + 1,
                },
                nativeTurnId: payload.turn.id,
                startedAt: codexTimestamp(payload.turn.startedAt),
              });
              const lateInterrupt = goalHold.context.turnRetryAttempts?.lateInterrupt;
              if (lateInterrupt !== undefined) next.turnRetryAttempts = { lateInterrupt };
              if (goalHold.context.modelOutputSinceLateInterrupt) {
                next.modelOutputSinceLateInterrupt = true;
              }
              const goalRun = continuedRuns.get(goalHold.context.providerTurnId) ?? [
                goalHold.context,
              ];
              goalRun.push(next);
              continuedRuns.set(goalHold.context.providerTurnId, goalRun);
              continuedRuns.set(next.providerTurnId, goalRun);
              yield* Deferred.succeed(goalHold.next, next);
              return;
            }
            // Pause orphan goal turns so they cannot work without an owning run.
            if (
              rootProviderThreads.has(payload.threadId) &&
              (goalsByNativeThread.get(payload.threadId)?.status === "active" ||
                goalStops.has(payload.threadId))
            ) {
              yield* Effect.logWarning("orchestration-v2.codex-goal-turn-without-run", {
                nativeThreadId: payload.threadId,
                nativeTurnId: payload.turn.id,
              });
              // After a restart the cut-off run's turn continues the goal, so only a Stop pauses it.
              const load = restartLoads.get(payload.threadId);
              const endedLoad = load?.ended === true ? load : undefined;
              const keepsGoal =
                load !== undefined && endedLoad === undefined && !goalStops.has(payload.threadId);
              // This turn shows that Codex accepted a load whose run already ended.
              if (endedLoad !== undefined) endedLoad.loaded = true;
              // Codex runs one turn on a thread at a time, so an earlier orphan turn has ended.
              yield* endOrphanTurn(payload.threadId);
              orphanTurns.set(payload.threadId, {
                nativeTurnId: payload.turn.id,
                ended: yield* Deferred.make<void>(),
              });
              yield* (
                keepsGoal
                  ? Effect.void
                  : endedLoad !== undefined
                    ? endRestartLoad(payload.threadId, endedLoad, true)
                    : client
                        .request("thread/goal/set", {
                          threadId: payload.threadId,
                          status: "paused",
                        })
                        .pipe(
                          Effect.catch((cause) =>
                            Effect.logWarning("orchestration-v2.codex-goal-pause-failed", {
                              cause,
                            }),
                          ),
                        )
              ).pipe(
                Effect.andThen(
                  requestTurnInterrupt({
                    threadId: payload.threadId,
                    turnId: payload.turn.id,
                  }),
                ),
                Effect.catch((cause) =>
                  Effect.logWarning("orchestration-v2.codex-goal-turn-stop-failed", { cause }),
                ),
                Effect.forkIn(scope),
              );
              return;
            }
            yield* rememberSubagentTurnStarted({
              nativeThreadId: payload.threadId,
              nativeTurnId: payload.turn.id,
              startedAt: codexTimestamp(payload.turn.startedAt),
            });
          }).pipe(Effect.orDie, turnTerminalizationPermit.withPermits(1)),
        );

        yield* client.handleServerNotification("thread/goal/updated", (payload) =>
          Effect.gen(function* () {
            recordNativeGoal(payload.threadId, providerGoalFromCodex(payload.goal));
            yield* emitGoalUpdate(payload.threadId);
            if (payload.goal.status !== "active") yield* releaseGoalHold(payload.threadId);
          }).pipe(turnTerminalizationPermit.withPermits(1)),
        );
        yield* client.handleServerNotification("thread/goal/cleared", (payload) =>
          Effect.gen(function* () {
            recordNativeGoal(payload.threadId, null);
            yield* emitGoalUpdate(payload.threadId);
            yield* releaseGoalHold(payload.threadId);
          }).pipe(turnTerminalizationPermit.withPermits(1)),
        );

        yield* client.handleServerNotification("error", (payload) =>
          Effect.gen(function* () {
            const context = yield* awaitActiveTurn(payload.turnId);
            if (context === undefined) {
              return;
            }
            const notificationCode = codexErrorInfoCode(payload.error.codexErrorInfo);
            if (!payload.willRetry) {
              context.latestProviderFailure = {
                nativeMessage: payload.error.message,
                nativeCode: notificationCode,
                ...(payload.error.codexErrorInfo === undefined
                  ? {}
                  : { errorInfo: payload.error.codexErrorInfo }),
                failure: withCodexManagedFailure(
                  makeProviderFailure({
                    message: payload.error.additionalDetails?.trim() || payload.error.message,
                    code: notificationCode,
                    class: codexTerminalFailureClass(
                      payload.error.codexErrorInfo,
                      notificationCode,
                    ),
                  }),
                  payload.error,
                ),
              };
              return;
            }
            const updatedAt = yield* DateTime.now;
            const previous = (yield* Ref.get(providerRetries)).get(context.providerTurnId);
            const progress = parseCodexRetryProgress(payload.error.message);
            const retry: OrchestrationV2ProviderRetry = {
              attempt: progress?.attempt ?? (previous?.retry.attempt ?? 0) + 1,
              // Codex drops the count once it starts waiting for the network, which has no limit.
              maxAttempts: progress?.maxAttempts ?? null,
              retryDelayMs: null,
            };
            const code = codexErrorInfoCode(payload.error.codexErrorInfo);
            const additionalDetails = payload.error.additionalDetails?.trim();
            const failure = withCodexManagedFailure(
              makeProviderFailure({
                message:
                  additionalDetails === undefined || additionalDetails.length === 0
                    ? payload.error.message
                    : additionalDetails,
                code,
                class: codexUsageLimitError(code, payload.error.codexErrorInfo)
                  ? "usage_limit"
                  : code?.startsWith("http") === true || code?.startsWith("responseStream") === true
                    ? "transport_error"
                    : "provider_error",
                retryable: true,
              }),
              payload.error,
            );
            const itemOrdinal =
              previous?.itemOrdinal ??
              (yield* resolveItemOrdinal(context, codexFailureItemKey(context)));
            const state: ActiveCodexProviderRetry = {
              id: previous === undefined ? codexFailureItemId(context) : previous.id,
              ...(previous?.context === undefined ? {} : { context: previous.context }),
              nativeMessage: payload.error.message,
              nativeCode: code,
              nativeDetails: additionalDetails
                ? (payload.error.additionalDetails ?? additionalDetails)
                : payload.error.message,
              ...(payload.error.codexErrorInfo === undefined
                ? {}
                : { errorInfo: payload.error.codexErrorInfo }),
              retry,
              failure,
              startedAt: previous?.startedAt ?? updatedAt,
              itemOrdinal,
            };
            yield* Ref.update(providerRetries, (current) => {
              const updated = new Map(current);
              updated.set(context.providerTurnId, state);
              return updated;
            });
            yield* watchProviderRetry(context, state);
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: codexRetryTurnItem(context, state, "running", updatedAt),
              ...(codexErrorHttpStatus(state.errorInfo) === 429 ? { rateLimited: true } : {}),
            });
          }).pipe(Effect.orDie),
        );

        const emitCompactionItem = Effect.fn("CodexAdapter.emitCompactionItem")(function* (
          context: ActiveCodexTurnContext,
          nativeItemId: string,
          status: "running" | "completed" | "failed" | "interrupted" | "cancelled",
          updatedAt: DateTime.Utc,
        ) {
          const { ordinal, startedAt } = yield* resolveItemPosition(
            context,
            nativeItemId,
            updatedAt,
          );
          // Codex reports the compacted size in a usage update just before item/completed.
          const before = context.compactionStartUsage.get(nativeItemId);
          const latest = context.latestContextUsage;
          if (status === "running") {
            context.compactionStartUsage.set(
              nativeItemId,
              latest ?? context.providerThread.contextUsage ?? null,
            );
          } else {
            context.compactionStartUsage.delete(nativeItemId);
          }
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CODEX_PROVIDER,
            turnItem: {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: CODEX_PROVIDER,
                nativeItemId,
              }),
              threadId: context.projectionThreadId,
              runId: context.projectionRunId,
              nodeId: context.providerNodeId,
              providerThreadId: context.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: codexNativeItemRef(nativeItemId),
              parentItemId: null,
              ordinal,
              type: "compaction",
              driver: CODEX_PROVIDER,
              status,
              ...(status === "completed" && before && latest && latest !== before
                ? { beforeTokenCount: before.usedTokens, afterTokenCount: latest.usedTokens }
                : {}),
              title:
                status === "running"
                  ? "Compacting context"
                  : status === "completed"
                    ? "Context compacted"
                    : status === "failed"
                      ? "Context compaction failed"
                      : "Context compaction stopped",
              startedAt,
              completedAt: status === "running" ? null : updatedAt,
              updatedAt,
            },
          });
        });

        // Unloading an idle thread kills its terminals without completing
        // their command items, while the shared provider session stays alive.
        yield* client.handleServerNotification("thread/closed", (payload) =>
          Effect.gen(function* () {
            const closing = threadClosings.get(payload.threadId);
            threadClosings.delete(payload.threadId);
            loadedConfig.delete(payload.threadId);
            endMcpStartupLoad(payload.threadId);
            const closedThread = rootProviderThreads.get(payload.threadId);
            if (closedThread !== undefined) threadCwds.delete(closedThread.id);
            yield* endOrphanTurn(payload.threadId);
            if (closing !== undefined) yield* Deferred.succeed(closing, undefined);
          }).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                const completedAt = yield* DateTime.now;
                for (const context of (yield* Ref.get(settledTurns)).values()) {
                  if (context.providerThread.nativeThreadRef?.nativeId !== payload.threadId)
                    continue;
                  const commands = (yield* Ref.get(runningCommandItemsByTurn)).get(
                    context.nativeTurnId,
                  );
                  const cancelled = (yield* Ref.get(unknownOutcomeCommandItemsByTurn)).get(
                    context.nativeTurnId,
                  );
                  context.closedCommandItemIds = new Set([
                    ...(context.closedCommandItemIds ?? []),
                    ...(commands?.keys() ?? []),
                    ...(cancelled ?? []),
                  ]);
                  yield* terminalizeRunningCommandItems(
                    context,
                    context.nativeTurnId,
                    "interrupted",
                    completedAt,
                  );
                  yield* Ref.update(runningCommandItemsByTurn, (current) => {
                    const updated = new Map(current);
                    updated.delete(context.nativeTurnId);
                    return updated;
                  });
                  yield* Ref.update(unknownOutcomeCommandItemsByTurn, (current) => {
                    const updated = new Map(current);
                    updated.delete(context.nativeTurnId);
                    return updated;
                  });
                  yield* publishAwaitedCommandRosters();
                  yield* clearImageWork(context);
                  yield* releaseSettledTurnIfIdle(context.nativeTurnId);
                }
              }).pipe(Effect.orDie, turnTerminalizationPermit.withPermits(1)),
            ),
          ),
        );

        yield* client.handleServerNotification("item/autoApprovalReview/completed", (payload) =>
          Effect.gen(function* () {
            const rationale = trimText(payload.review.rationale);
            if (payload.review.status !== "denied" || !payload.targetItemId || !rationale) return;
            const resolved = yield* resolveItemEventContext(payload.turnId);
            if (resolved === undefined) return;
            (resolved.context.autoReviewDenials ??= new Map()).set(
              payload.targetItemId,
              `Auto-review denied this command: ${rationale}`,
            );
          }),
        );

        yield* client.handleServerNotification("item/started", (payload) =>
          Effect.gen(function* () {
            const context = yield* awaitActiveTurn(payload.turnId);
            if (context === undefined) {
              return;
            }

            if (payload.item.type === "contextCompaction") {
              yield* emitCompactionItem(
                context,
                payload.item.id,
                "running",
                DateTime.makeUnsafe(payload.startedAtMs),
              );
              return;
            }

            if (payload.item.type === "userMessage") {
              context.promptPending = false;
              yield* markSteerRecorded(context, payload.item.clientId);
              yield* emitSubagentUserMessage(
                context,
                payload.item,
                DateTime.makeUnsafe(payload.startedAtMs),
              );
              return;
            }

            if (payload.item.type === "subAgentActivity") {
              markSubagentUsage(context);
              yield* registerSubagentActivity({
                context,
                item: payload.item,
              });
              return;
            }

            // Codex opens text streams with an empty item before the first delta.
            const { item } = payload;
            if (
              item.type === "commandExecution" ||
              item.type === "fileChange" ||
              item.type === "mcpToolCall" ||
              item.type === "dynamicToolCall" ||
              item.type === "collabAgentToolCall" ||
              item.type === "webSearch" ||
              item.type === "imageView" ||
              item.type === "imageGeneration" ||
              item.type === "sleep" ||
              ((item.type === "agentMessage" || item.type === "plan") && item.text.length > 0) ||
              (item.type === "reasoning" &&
                (item.summary?.some(Boolean) || item.content?.some(Boolean)))
            ) {
              yield* completeProviderRetry(context, yield* DateTime.now);
            }
            if (payload.item.type !== "reasoning") {
              yield* resolveItemPosition(
                context,
                payload.item.id,
                DateTime.makeUnsafe(payload.startedAtMs),
              );
            }

            if (payload.item.type === "fileChange") {
              context.fileChangeKindsByItem.set(
                payload.item.id,
                Object.fromEntries(payload.item.changes.map(({ path, kind }) => [path, kind])),
              );
              if (!codexItemStatus(payload.item.status).completed) {
                context.runningFileChangeItems.set(payload.item.id, payload.item);
              }
              yield* emitFileChangeArtifacts(context, payload.item);
              return;
            }

            if (payload.item.type === "agentMessage") {
              if (payload.item.phase != null)
                context.messagePhases.set(payload.item.id, payload.item.phase);
              if (payload.item.delivery === "async") context.asyncMessageIds.add(payload.item.id);
              if (payload.item.phase == null || payload.item.phase === "final_answer") {
                context.finalAnswerItemIds.add(payload.item.id);
              }
              return;
            }

            if (payload.item.type === "imageGeneration") {
              if (!(yield* Ref.get(interruptingNativeTurns)).has(payload.turnId)) {
                imageTurn(payload.turnId).running.set(payload.item.id, {
                  revisedPrompt: payload.item.revisedPrompt ?? null,
                  transparentBackground: payload.item.transparentBackground ?? null,
                });
                yield* emitImageGenerationItem(context, payload.item, false);
                yield* emitImageWorkState(context, true);
              }
              return;
            }

            if (payload.item.type === "commandExecution") {
              if (!codexItemStatus(payload.item.status).completed) {
                yield* trackRunningCommandItem(payload.turnId, {
                  id: payload.item.id,
                  command: payload.item.command,
                  ...(payload.item.aggregatedOutput === null ||
                  payload.item.aggregatedOutput === undefined
                    ? {}
                    : { aggregatedOutput: payload.item.aggregatedOutput }),
                  ...(typeof payload.item.processId === "string"
                    ? { processId: payload.item.processId }
                    : {}),
                });
              }
              const artifacts = yield* buildCommandExecutionArtifacts(context, payload.item);
              yield* emitProviderEvent({
                type: "node.updated",
                driver: CODEX_PROVIDER,
                node: artifacts.node,
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: artifacts.turnItem,
              });
              yield* reportSubagentProgress(context, payload.item.command);
              return;
            }

            if (payload.item.type === "mcpToolCall" || payload.item.type === "dynamicToolCall") {
              if (!codexItemStatus(payload.item.status).completed) {
                yield* trackRunningDynamicTool(payload.turnId, payload.item);
              }
              const artifacts = yield* buildDynamicToolArtifacts(context, payload.item);
              yield* emitProviderEvent({
                type: "node.updated",
                driver: CODEX_PROVIDER,
                node: artifacts.node,
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: artifacts.turnItem,
              });
              if (artifacts.turnItem.type === "dynamic_tool") {
                yield* reportSubagentProgress(
                  context,
                  artifacts.turnItem.title ?? artifacts.turnItem.toolName,
                );
              }
              return;
            }

            if (payload.item.type !== "webSearch") {
              return;
            }

            context.runningWebSearchItems.set(payload.item.id, payload.item);
            const artifacts = yield* buildWebSearchArtifacts({
              context,
              item: payload.item,
              status: "running",
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: artifacts.node,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: artifacts.turnItem,
            });
          }).pipe(Effect.orDie, turnTerminalizationPermit.withPermits(1)),
        );

        yield* client.handleServerNotification("item/completed", (payload) =>
          Effect.gen(function* () {
            if (payload.item.type === "contextCompaction")
              yield* Ref.update(threadsAwaitingContextRestore, (current) =>
                new Set(current).add(payload.threadId),
              );
            if (
              (payload.item.type === "subAgentActivity" ||
                payload.item.type === "collabAgentToolCall") &&
              (yield* Ref.get(terminalizedNonCompletedNativeTurns)).has(payload.turnId)
            )
              return;
            // Child lifecycle notifications outlive the parent's turn context. An unknown
            // interacted child still needs it, to register on this session.
            if (
              payload.item.type === "subAgentActivity" &&
              payload.item.kind !== "started" &&
              (payload.item.kind !== "interacted" ||
                (yield* Ref.get(subagentThreads)).has(payload.item.agentThreadId))
            ) {
              yield* registerSubagentActivity({ item: payload.item });
              return;
            }
            if (payload.item.type === "collabAgentToolCall" && payload.item.tool !== "spawnAgent") {
              yield* updateSubagentStates({ item: payload.item });
              return;
            }
            const resolved = yield* resolveItemEventContext(payload.turnId);
            if (resolved === undefined) {
              return;
            }
            const { context, settled } = resolved;

            // A non-streaming reply may carry its first text only on completion.
            if (
              !settled &&
              (((payload.item.type === "agentMessage" || payload.item.type === "plan") &&
                payload.item.text.length > 0) ||
                (payload.item.type === "reasoning" &&
                  (payload.item.summary?.some(Boolean) || payload.item.content?.some(Boolean))))
            ) {
              yield* completeProviderRetry(context, yield* DateTime.now);
            }

            if (payload.item.type === "reasoning") {
              yield* completeReasoning(payload.turnId, payload.item);
              return;
            }

            if (payload.item.type === "contextCompaction") {
              yield* emitCompactionItem(
                context,
                payload.item.id,
                "completed",
                DateTime.makeUnsafe(payload.completedAtMs),
              );
              return;
            }

            if (payload.item.type === "userMessage") {
              context.promptPending = false;
              yield* markSteerRecorded(context, payload.item.clientId);
              if (yield* emitSubagentUserMessage(context, payload.item)) {
                return;
              }
            }

            if (payload.item.type === "commandExecution") {
              // Other tools can retain the context after thread closure.
              if (context.closedCommandItemIds?.has(payload.item.id)) return;
              const userStopped = yield* Ref.modify(userStoppedCommandItemIds, (current) => {
                const updated = new Set(current);
                return [updated.delete(payload.item.id), updated] as const;
              });
              // Its run stopped listening once the command settled, so the result is session-scoped.
              const settledUnknown = yield* Ref.modify(
                unknownOutcomeCommandItemsByTurn,
                (current) => {
                  const items = current.get(payload.turnId);
                  if (items === undefined || !items.has(payload.item.id)) {
                    return [false, current] as const;
                  }
                  const remaining = new Set(items);
                  remaining.delete(payload.item.id);
                  const updated = new Map(current);
                  if (remaining.size === 0) updated.delete(payload.turnId);
                  else updated.set(payload.turnId, remaining);
                  return [true, updated] as const;
                },
              );
              const artifacts = yield* buildCommandExecutionArtifacts(context, payload.item);
              const item = payload.item;
              // Untracking can let an update close this dispatch fiber. Hand the wake to
              // the server queue before accepting an interruption.
              yield* Effect.gen(function* () {
                const turnDrained = yield* clearRunningCommandItem(payload.turnId, item.id, {
                  ...artifacts,
                  sessionScoped: settledUnknown,
                });
                if (
                  settled &&
                  context.subagent === null &&
                  continuationRequests !== undefined &&
                  !userStopped &&
                  !(yield* Ref.get(interruptingNativeTurns)).has(payload.turnId)
                ) {
                  const alreadyOffered = yield* Ref.modify(
                    offeredContinuationItemsByTurn,
                    (current) => {
                      const items = current.get(payload.turnId);
                      if (items !== undefined && items.has(item.id)) {
                        return [true, current] as const;
                      }
                      const updated = new Map(current);
                      const updatedItems = new Set(items ?? []);
                      updatedItems.add(item.id);
                      updated.set(payload.turnId, updatedItems);
                      return [false, updated] as const;
                    },
                  );
                  if (!alreadyOffered) {
                    yield* continuationRequests.offer({
                      threadId: context.projectionThreadId,
                      providerThreadId: context.providerThread.id,
                      driver: CODEX_PROVIDER,
                      // Codex starts a new turn from this text, so nothing is buffered.
                      delivery: "message_text",
                      detail: codexBackgroundCommandDetail(item),
                      notification: {
                        ...backgroundWorkNotification([
                          {
                            kind: "command",
                            label: item.command,
                            outcome:
                              item.exitCode === 0
                                ? "completed"
                                : item.exitCode == null
                                  ? "unknown"
                                  : "failed",
                            exitCode: item.exitCode ?? undefined,
                          },
                        ]),
                        detail: item.command,
                      },
                    });
                  }
                }
                if (settled && turnDrained) {
                  yield* releaseSettledTurnIfIdle(payload.turnId);
                }
              }).pipe(Effect.uninterruptible);
              return;
            }

            if (payload.item.type === "mcpToolCall" || payload.item.type === "dynamicToolCall") {
              const { item, resource } =
                payload.item.type === "mcpToolCall" && isCodexSoundTool(payload.item)
                  ? codexSoundResult(payload.item)
                  : { item: payload.item, resource: codexMcpAppResourceUri(payload.item) };
              if (resource !== undefined && item.type === "mcpToolCall") {
                yield* captureMcpResult(context, payload.turnId, item, resource).pipe(
                  Effect.uninterruptible,
                );
                return;
              }
              yield* buildDynamicToolArtifacts(context, item).pipe(
                Effect.onExit((exit) =>
                  clearRunningDynamicTool(
                    payload.turnId,
                    item.id,
                    Exit.isSuccess(exit) ? exit.value : undefined,
                  ),
                ),
              );
              if (settled) {
                yield* releaseSettledTurnIfIdle(payload.turnId);
              }
              return;
            }

            if (payload.item.type === "fileChange") {
              context.fileChangeKindsByItem.delete(payload.item.id);
              context.runningFileChangeItems.delete(payload.item.id);
              yield* emitFileChangeArtifacts(context, payload.item);
              return;
            }

            if (payload.item.type === "webSearch") {
              context.runningWebSearchItems.delete(payload.item.id);
              const artifacts = yield* buildWebSearchArtifacts({
                context,
                item: payload.item,
                status: "completed",
              });
              yield* emitProviderEvent({
                type: "node.updated",
                driver: CODEX_PROVIDER,
                node: artifacts.node,
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: artifacts.turnItem,
              });
              return;
            }

            if (payload.item.type === "plan") {
              yield* planDeltas.complete({
                turnId: payload.turnId,
                itemId: payload.item.id,
                ...(payload.item.text.length > 0 ? { finalText: payload.item.text } : {}),
              });
              return;
            }

            if (payload.item.type === "collabAgentToolCall") {
              if (payload.item.tool === "spawnAgent") markSubagentUsage(context);
              yield* registerSubagentThreads({
                context,
                item: payload.item,
              });
              yield* updateSubagentStates({
                item: payload.item,
              });
              return;
            }

            if (payload.item.type === "subAgentActivity") {
              markSubagentUsage(context);
              yield* registerSubagentActivity({
                context,
                item: payload.item,
              });
              return;
            }

            if (payload.item.type === "imageGeneration") {
              if ((yield* Ref.get(interruptingNativeTurns)).has(payload.turnId)) return;
              if (context.cancelledImageItemIds?.has(payload.item.id)) return;
              yield* emitImageGenerationItem(context, payload.item, true);
              const { id, savedPath, status, failure } = payload.item;
              const state = imageTurn(payload.turnId);
              if (savedPath?.trim() && status === "completed" && failure == null) {
                state.saved.set(id, savedPath);
              }
              // Idle release runs concurrently, so keep this work pending through projection.
              if (settled) {
                yield* projectGeneratedImages(context, payload.turnId);
              }
              state.running.delete(id);
              yield* emitImageWorkState(context, state.running.size > 0 || state.saved.size > 0);
              if (settled) {
                yield* releaseSettledTurnIfIdle(payload.turnId);
              }
              return;
            }

            if (payload.item.type === "imageView") {
              const artifacts = yield* buildDynamicToolArtifacts(context, {
                type: "dynamicToolCall",
                id: payload.item.id,
                tool: "view_image",
                arguments: { path: payload.item.path },
                status: "completed",
              });
              yield* emitProviderEvent({
                type: "node.updated",
                driver: CODEX_PROVIDER,
                node: artifacts.node,
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: { ...artifacts.turnItem, viewedImagePath: payload.item.path },
              });
              return;
            }

            if (payload.item.type !== "agentMessage") {
              return;
            }

            if (payload.item.delivery === "async" && payload.item.questions?.length) {
              const artifacts = yield* buildUserInputRequestArtifacts({
                context,
                nativeItemId: payload.item.id,
                nativeRequestId: `async:${payload.item.id}`,
                responseMode: "message",
                questions: payload.item.questions.map((question, index) => ({
                  id: String(index),
                  header: "Question",
                  question: question.title,
                  options: (question.options ?? []).map((label) => ({ label, description: "" })),
                })),
              });
              yield* emitProviderEvent({
                type: "node.updated",
                driver: CODEX_PROVIDER,
                node: artifacts.node,
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: artifacts.turnItem,
              });
              yield* emitProviderEvent({
                type: "runtime_request.updated",
                driver: CODEX_PROVIDER,
                threadId: artifacts.node.threadId,
                runtimeRequest: artifacts.request,
              });
              context.finalAnswerItemIds.delete(payload.item.id);
              return;
            }

            if (payload.item.phase != null)
              context.messagePhases.set(payload.item.id, payload.item.phase);
            if (payload.item.delivery === "async") context.asyncMessageIds.add(payload.item.id);
            // An empty completion replaces nothing, so it must not supersede a reply that showed text.
            else if (payload.item.text.trim().length > 0)
              context.latestAgentMessageId = payload.item.id;
            const finalAnswer = payload.item.phase == null || payload.item.phase === "final_answer";
            if (finalAnswer) context.finalAnswerItemIds.add(payload.item.id);
            const subagent = context.subagent;
            const reportResult =
              subagent !== null &&
              finalAnswer &&
              !isDuplicateFinalAnswer(context, payload.item.id, payload.item.text);
            const text = yield* agentMessageDeltas.complete({
              turnId: payload.turnId,
              itemId: payload.item.id,
              finalText: payload.item.text,
            });
            context.finalAnswerItemIds.delete(payload.item.id);
            if (reportResult) {
              yield* emitSubagentTaskUpdate({
                subagent,
                status: subagent.task.status,
                result: text,
              });
            }
          }).pipe(Effect.orDie, turnTerminalizationPermit.withPermits(1)),
        );

        yield* client.handleServerRequest("item/commandExecution/requestApproval", (payload) =>
          Effect.gen(function* () {
            const context = yield* awaitActiveTurn(payload.turnId);
            if (context === undefined) {
              return yield* toProtocolError(
                `No active Codex turn context for approval turn ${payload.turnId}.`,
                payload,
              );
            }
            // T3's Full access policy is granular, under which Codex still asks before commands it
            // deems dangerous. Managed-network asks enforce the user's allowlist, so they still ask.
            if (
              context.input.runtimePolicy.runtimeMode === "full-access" &&
              context.input.runtimePolicy.approvalPolicy === undefined &&
              context.input.runtimePolicy.sandboxPolicy === undefined &&
              payload.networkApprovalContext == null &&
              (payload.proposedNetworkPolicyAmendments ?? []).length === 0
            ) {
              return {
                decision: "accept",
              } satisfies CodexSchema.CommandExecutionRequestApprovalResponse;
            }
            const allowance = sessionAllowance(payload.threadId, context);
            if (allowance.has("command")) {
              return {
                decision: "acceptForSession",
              } satisfies CodexSchema.CommandExecutionRequestApprovalResponse;
            }

            const nativeRequestId = payload.approvalId ?? payload.itemId;
            const artifacts = yield* buildApprovalRequestArtifacts({
              context,
              nativeItemId: payload.itemId,
              nativeRequestId,
              requestKind: "command",
              prompt: codexCommandApprovalPrompt(payload) ?? null,
              reason: payload.reason,
            });
            const decision = yield* Deferred.make<ProviderApprovalDecision, never>();
            yield* Ref.update(pendingRuntimeRequests, (current) => {
              const updated = new Map(current);
              updated.set(String(artifacts.request.id), {
                type: "approval",
                requestKind: "command",
                decision,
                // Network and follow-up approvals come from a command that is already running.
                ...(payload.approvalId == null && payload.networkApprovalContext == null
                  ? { gatedItem: { context, itemId: payload.itemId } }
                  : {}),
              });
              return updated;
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: artifacts.node,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: artifacts.turnItem,
            });
            yield* emitProviderEvent({
              type: "runtime_request.updated",
              driver: CODEX_PROVIDER,
              threadId: artifacts.node.threadId,
              runtimeRequest: artifacts.request,
            });

            const resolved = yield* Deferred.await(decision).pipe(
              Effect.ensuring(
                Ref.update(pendingRuntimeRequests, (current) => {
                  const updated = new Map(current);
                  updated.delete(String(artifacts.request.id));
                  return updated;
                }),
              ),
            );
            // An answer that lands after an unconfirmed Stop lets the command run after all.
            context.stoppedAwaitingApprovalItemIds?.delete(payload.itemId);
            if (resolved === "acceptForSession" || resolved === "acceptAlways") {
              allowance.add("command");
            }
            return {
              decision: resolved === "acceptAlways" ? "acceptForSession" : resolved,
            } satisfies CodexSchema.CommandExecutionRequestApprovalResponse;
          }).pipe(Effect.orDie),
        );

        yield* client.handleServerRequest("item/fileChange/requestApproval", (payload) =>
          Effect.gen(function* () {
            const context = yield* awaitActiveTurn(payload.turnId);
            if (context === undefined) {
              return yield* toProtocolError(
                `No active Codex turn context for file change approval turn ${payload.turnId}.`,
                payload,
              );
            }
            const allowance = sessionAllowance(payload.threadId, context);
            if (allowance.has("file-change")) {
              return {
                decision: "acceptForSession",
              } satisfies CodexSchema.FileChangeRequestApprovalResponse;
            }

            const artifacts = yield* buildApprovalRequestArtifacts({
              context,
              nativeItemId: payload.itemId,
              nativeRequestId: payload.itemId,
              requestKind: "file-change",
              prompt:
                codexFileChangeApprovalPrompt({
                  ...payload,
                  fileChanges: context.fileChangeKindsByItem.get(payload.itemId) ?? {},
                }) ?? null,
              reason: payload.reason,
            });
            const decision = yield* Deferred.make<ProviderApprovalDecision, never>();
            yield* Ref.update(pendingRuntimeRequests, (current) => {
              const updated = new Map(current);
              updated.set(String(artifacts.request.id), {
                type: "approval",
                requestKind: "file-change",
                decision,
                gatedItem: { context, itemId: payload.itemId },
              });
              return updated;
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: artifacts.node,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: artifacts.turnItem,
            });
            yield* emitProviderEvent({
              type: "runtime_request.updated",
              driver: CODEX_PROVIDER,
              threadId: artifacts.node.threadId,
              runtimeRequest: artifacts.request,
            });

            const resolved = yield* Deferred.await(decision).pipe(
              Effect.ensuring(
                Ref.update(pendingRuntimeRequests, (current) => {
                  const updated = new Map(current);
                  updated.delete(String(artifacts.request.id));
                  return updated;
                }),
              ),
            );
            context.stoppedAwaitingApprovalItemIds?.delete(payload.itemId);
            if (resolved === "acceptForSession" || resolved === "acceptAlways") {
              allowance.add("file-change");
            }
            return {
              decision: resolved === "acceptAlways" ? "acceptForSession" : resolved,
            } satisfies CodexSchema.FileChangeRequestApprovalResponse;
          }).pipe(Effect.orDie),
        );

        yield* client.handleServerRequest("item/permissions/requestApproval", (payload) =>
          Effect.gen(function* () {
            const context = yield* awaitActiveTurn(payload.turnId);
            if (context === undefined) {
              return yield* toProtocolError(
                `No active Codex turn context for permissions approval turn ${payload.turnId}.`,
                payload,
              );
            }

            const requestKind = providerRequestKindFromPermissions(payload.permissions);
            const artifacts = yield* buildApprovalRequestArtifacts({
              context,
              nativeItemId: payload.itemId,
              nativeRequestId: payload.itemId,
              requestKind,
              prompt: codexPermissionsApprovalPrompt(payload.permissions) ?? null,
              reason: payload.reason,
            });
            const decision = yield* Deferred.make<ProviderApprovalDecision, never>();
            yield* Ref.update(pendingRuntimeRequests, (current) => {
              const updated = new Map(current);
              updated.set(String(artifacts.request.id), {
                type: "approval",
                requestKind,
                decision,
              });
              return updated;
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: artifacts.node,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: artifacts.turnItem,
            });
            yield* emitProviderEvent({
              type: "runtime_request.updated",
              driver: CODEX_PROVIDER,
              threadId: artifacts.node.threadId,
              runtimeRequest: artifacts.request,
            });

            const resolved = yield* Deferred.await(decision).pipe(
              Effect.ensuring(
                Ref.update(pendingRuntimeRequests, (current) => {
                  const updated = new Map(current);
                  updated.delete(String(artifacts.request.id));
                  return updated;
                }),
              ),
            );
            return permissionsResponseFromDecision({
              decision: resolved,
              permissions: payload.permissions,
            });
          }).pipe(Effect.orDie),
        );

        let nextElicitationOrdinal = 0;
        yield* client.handleServerRequest("mcpServer/elicitation/request", (payload) =>
          Effect.gen(function* () {
            const acceptance = toMcpElicitationResponse(payload, "accept");
            // An approval cannot fill this form, so the person answers it, in Full access too.
            const form =
              acceptance.action === "accept" || payload.mode === "url"
                ? undefined
                : parseElicitationForm(payload.requestedSchema, payload.message);
            if (acceptance.action !== "accept" && !form?.questions.length) {
              yield* Effect.logWarning("Cancelled an unsupported MCP elicitation.", {
                serverName: payload.serverName,
                mode: payload.mode,
              });
              return {
                action: "cancel",
              } satisfies CodexSchema.McpServerElicitationRequestResponse;
            }
            const context =
              payload.turnId === undefined || payload.turnId === null
                ? yield* awaitRegisteredTurn(findActiveTurnByNativeThreadId(payload.threadId))
                : yield* awaitActiveTurn(payload.turnId);
            if (context === undefined) {
              yield* Effect.logWarning(
                "Cancelled an MCP elicitation without an active Codex turn context.",
                { serverName: payload.serverName },
              );
              return {
                action: "cancel",
              } satisfies CodexSchema.McpServerElicitationRequestResponse;
            }

            if (form !== undefined) {
              // Reserve the id before building the card can yield to another form.
              const nativeRequestId = `mcp-elicitation:${payload.serverName}:${context.providerTurnId}:${nextElicitationOrdinal++}`;
              const artifacts = yield* buildUserInputRequestArtifacts({
                context,
                nativeItemId: nativeRequestId,
                nativeRequestId,
                questions: [],
              });
              const answers = yield* awaitUserInputAnswers({
                ...artifacts,
                turnItem: {
                  ...artifacts.turnItem,
                  // A field's own description replaces the form's message, which says what is asked.
                  questions: form.questions.map((question, index) => ({
                    ...question,
                    question:
                      index === 0 && question.question !== payload.message
                        ? nonEmptyText(
                            `${payload.message}\n\n${question.question}`,
                            question.header,
                          )
                        : nonEmptyText(question.question, question.header),
                  })),
                },
              });
              if (typeof answers === "string") return { action: answers };
              const content = form.content(answers);
              return (
                content === undefined ? { action: "cancel" } : { action: "accept", content }
              ) satisfies CodexSchema.McpServerElicitationRequestResponse;
            }

            // T3's own tools leave what they ask with the thread's MCP session while they wait.
            // A request is T3's when it is one of those, whatever a server calls itself.
            const ownRequest = CODEX_T3_MCP_SERVERS.has(payload.serverName)
              ? yield* mcpSessions.findApprovalRequest(context.input.threadId, payload.message)
              : undefined;
            // T3 Code asks only when a person has to answer, so its own request is never
            // answered here: a turn's runtime mode alone does not say the thread is in Full access.
            if (
              ownRequest === undefined &&
              context.input.runtimePolicy.runtimeMode === "full-access"
            ) {
              return acceptance;
            }

            const nativeRequestId =
              payload.mode === "url"
                ? payload.elicitationId
                : `mcp-elicitation:${payload.serverName}`;
            const described = describeMcpElicitation(payload);
            const tool = persistableCodexMcpTool(payload);
            const server = payload.serverName;
            const projectApproval: CodexMcpToolApproval | undefined =
              ownRequest === undefined &&
              loadedConfig.get(payload.threadId)?.hasT3Mcp === true &&
              (server === CODEX_T3_MCP_SERVER || server === CODEX_T3_DIRECT_MCP_SERVER) &&
              tool !== undefined &&
              resolveT3McpToolId(tool) === tool
                ? {
                    projectId: context.input.appThread.projectId,
                    instanceId: adapterOptions.instanceId,
                    server,
                    tool,
                  }
                : undefined;
            if (projectApproval !== undefined) {
              const key = codexMcpToolApprovalKey(projectApproval);
              const remembered = yield* serverSettings.getSettings.pipe(
                Effect.map((settings) =>
                  settings.codexMcpToolApprovals.some(
                    (approval) => codexMcpToolApprovalKey(approval) === key,
                  ),
                ),
                Effect.orElseSucceed(() => false),
              );
              if (remembered) return acceptance;
            }
            const artifacts = yield* buildApprovalRequestArtifacts({
              context,
              nativeItemId: nativeRequestId,
              nativeRequestId,
              requestKind: "mcp-elicitation",
              prompt: payload.message,
              // T3 Code asking is the app itself, so there is no other app to name.
              ...(ownRequest === undefined
                ? { appName: described.appName }
                : { pushHooks: ownRequest.pushHooks }),
              options: described.options.flatMap((option) =>
                option.decision !== "acceptAlways" || !CODEX_T3_MCP_SERVERS.has(server)
                  ? [option]
                  : projectApproval === undefined
                    ? []
                    : [{ ...option, label: "Always allow in this project", scope: "project" }],
              ),
            });
            const decision = yield* Deferred.make<ProviderApprovalDecision, never>();
            yield* Ref.update(pendingRuntimeRequests, (current) => {
              const updated = new Map(current);
              updated.set(String(artifacts.request.id), {
                type: "approval",
                requestKind: "mcp-elicitation",
                decision,
              });
              return updated;
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: artifacts.node,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: artifacts.turnItem,
            });
            yield* emitProviderEvent({
              type: "runtime_request.updated",
              driver: CODEX_PROVIDER,
              threadId: artifacts.node.threadId,
              runtimeRequest: artifacts.request,
            });

            const resolved = yield* Deferred.await(decision).pipe(
              Effect.ensuring(
                Ref.update(pendingRuntimeRequests, (current) => {
                  const updated = new Map(current);
                  updated.delete(String(artifacts.request.id));
                  return updated;
                }),
              ),
            );
            if (resolved === "acceptAlways" && projectApproval !== undefined) {
              yield* serverSettings
                .updateSettings({ rememberCodexMcpToolApproval: projectApproval })
                .pipe(
                  Effect.catchTags({
                    ServerSettingsError: () =>
                      emitSystemNotice(
                        context,
                        `mcp-approval-save-failed:${artifacts.request.id}`,
                        "Tool approval not saved",
                        `Approved ${projectApproval.tool} for this call only. T3 Code couldn't save the project approval and will ask again next time.`,
                        "warning",
                      ),
                  }),
                );
            }
            // Built-in servers have no entry in Codex's config.toml. T3 checks its own grant
            // on every call so revoking one also takes effect in threads that are still open.
            const response =
              resolved === "acceptAlways" && CODEX_T3_MCP_SERVERS.has(server)
                ? acceptance
                : toMcpElicitationResponse(payload, resolved);
            // The person's answer in the app is what T3 Code's own request goes by, so it is
            // left with the request before Codex carries a reply back.
            if (ownRequest !== undefined) {
              yield* mcpSessions.answerApprovalRequests(
                context.input.threadId,
                payload.message,
                response.action === "accept",
              );
            }
            return response;
          }).pipe(Effect.orDie),
        );

        yield* client.handleServerRequest("execCommandApproval", (payload) =>
          Effect.gen(function* () {
            const context = yield* findActiveTurnByNativeThreadId(payload.conversationId);
            if (context === undefined) {
              return yield* toProtocolError(
                `No active Codex turn context for exec approval thread ${payload.conversationId}.`,
                payload,
              );
            }
            const allowance = sessionAllowance(payload.conversationId, context);
            if (allowance.has("command")) {
              return {
                decision: "approved_for_session",
              } satisfies CodexSchema.ExecCommandApprovalResponse;
            }

            const nativeRequestId = payload.approvalId ?? payload.callId;
            const artifacts = yield* buildApprovalRequestArtifacts({
              context,
              nativeItemId: payload.callId,
              nativeRequestId,
              requestKind: "command",
              prompt:
                codexCommandApprovalPrompt({
                  command: payload.command.join(" "),
                  cwd: payload.cwd,
                }) ?? null,
              reason: payload.reason,
            });
            const decision = yield* Deferred.make<ProviderApprovalDecision, never>();
            yield* Ref.update(pendingRuntimeRequests, (current) => {
              const updated = new Map(current);
              updated.set(String(artifacts.request.id), {
                type: "approval",
                requestKind: "command",
                decision,
              });
              return updated;
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: artifacts.node,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: artifacts.turnItem,
            });
            yield* emitProviderEvent({
              type: "runtime_request.updated",
              driver: CODEX_PROVIDER,
              threadId: artifacts.node.threadId,
              runtimeRequest: artifacts.request,
            });

            const resolved = yield* Deferred.await(decision).pipe(
              Effect.ensuring(
                Ref.update(pendingRuntimeRequests, (current) => {
                  const updated = new Map(current);
                  updated.delete(String(artifacts.request.id));
                  return updated;
                }),
              ),
            );
            if (resolved === "acceptForSession" || resolved === "acceptAlways") {
              allowance.add("command");
            }
            return {
              decision: approvalDecisionToLegacyReviewDecision(resolved),
            } satisfies CodexSchema.ExecCommandApprovalResponse;
          }).pipe(Effect.orDie),
        );

        yield* client.handleServerRequest("applyPatchApproval", (payload) =>
          Effect.gen(function* () {
            const context = yield* findActiveTurnByNativeThreadId(payload.conversationId);
            if (context === undefined) {
              return yield* toProtocolError(
                `No active Codex turn context for apply patch approval thread ${payload.conversationId}.`,
                payload,
              );
            }
            const allowance = sessionAllowance(payload.conversationId, context);
            if (allowance.has("file-change")) {
              return {
                decision: "approved_for_session",
              } satisfies CodexSchema.ApplyPatchApprovalResponse;
            }

            const artifacts = yield* buildApprovalRequestArtifacts({
              context,
              nativeItemId: payload.callId,
              nativeRequestId: payload.callId,
              requestKind: "file-change",
              prompt: codexFileChangeApprovalPrompt(payload) ?? null,
              reason: payload.reason,
            });
            const decision = yield* Deferred.make<ProviderApprovalDecision, never>();
            yield* Ref.update(pendingRuntimeRequests, (current) => {
              const updated = new Map(current);
              updated.set(String(artifacts.request.id), {
                type: "approval",
                requestKind: "file-change",
                decision,
              });
              return updated;
            });
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: artifacts.node,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: artifacts.turnItem,
            });
            yield* emitProviderEvent({
              type: "runtime_request.updated",
              driver: CODEX_PROVIDER,
              threadId: artifacts.node.threadId,
              runtimeRequest: artifacts.request,
            });

            const resolved = yield* Deferred.await(decision).pipe(
              Effect.ensuring(
                Ref.update(pendingRuntimeRequests, (current) => {
                  const updated = new Map(current);
                  updated.delete(String(artifacts.request.id));
                  return updated;
                }),
              ),
            );
            if (resolved === "acceptForSession" || resolved === "acceptAlways") {
              allowance.add("file-change");
            }
            return {
              decision: approvalDecisionToLegacyReviewDecision(resolved),
            } satisfies CodexSchema.ApplyPatchApprovalResponse;
          }).pipe(Effect.orDie),
        );

        yield* client.handleServerRequest("item/tool/requestUserInput", (payload) =>
          Effect.gen(function* () {
            const context = yield* awaitActiveTurn(payload.turnId);
            if (context === undefined) {
              return yield* toProtocolError(
                `No active Codex turn context for user input request turn ${payload.turnId}.`,
                payload,
              );
            }

            const artifacts = yield* buildUserInputRequestArtifacts({
              context,
              nativeItemId: payload.itemId,
              nativeRequestId: payload.itemId,
              questions: payload.questions,
            });
            const resolved = yield* awaitUserInputAnswers(artifacts);
            return {
              answers: toCodexUserInputAnswers(
                typeof resolved === "string" ? {} : resolved,
                artifacts.nativeQuestionIds,
              ),
            } satisfies CodexSchema.ToolRequestUserInputResponse;
          }).pipe(Effect.orDie),
        );

        const makeRootTerminalEvent = Effect.fn("CodexAdapter.makeRootTerminalEvent")(
          function* (input: {
            readonly context: ActiveCodexTurnContext;
            readonly status: OrchestrationV2ProviderTurn["status"];
            readonly completedAt: DateTime.Utc;
            readonly promptDropped?: true;
            readonly failureMessage?: string;
            readonly failureErrorInfo?: CodexErrorInfo;
            readonly providerRetry?: ActiveCodexProviderRetry;
          }): Effect.fn.Return<CodexRootTerminalEvent> {
            const terminalStatus = providerTurnStatusToTerminal(input.status);
            if (terminalStatus === "failed") {
              const previousFailure = input.context.latestProviderFailure ?? input.providerRetry;
              const failureCode =
                input.failureErrorInfo === undefined
                  ? undefined
                  : codexErrorInfoCode(input.failureErrorInfo);
              const failureClass = codexTerminalFailureClass(
                input.failureErrorInfo,
                failureCode ?? null,
              );
              // Retry exhaustion without a status cannot replace the notification's evidence.
              const completionHasClass =
                failureCode != null &&
                !codexTerminalErrorNeedsEvidence(input.failureErrorInfo, failureCode);
              let failure =
                previousFailure !== undefined &&
                (input.failureMessage === undefined ||
                  input.failureMessage === previousFailure.nativeMessage) &&
                (failureCode === undefined || failureCode === previousFailure.nativeCode) &&
                (!completionHasClass || previousFailure.failure.class === failureClass)
                  ? previousFailure.failure
                  : withCodexManagedFailure(
                      makeProviderFailure({
                        message: input.failureMessage,
                        code: failureCode,
                        class: failureClass,
                      }),
                      input.failureMessage,
                    );
              const retry = input.providerRetry;
              const notification = input.context.latestProviderFailure;
              // Codex 0.164 reports an exhausted stream error as `other` with the same details.
              if (
                codexTerminalErrorNeedsEvidence(input.failureErrorInfo, failure.code) &&
                failure.class === "provider_error" &&
                (notification === undefined ||
                  notification.failure.class === "transport_error" ||
                  codexTerminalErrorNeedsEvidence(
                    notification.errorInfo,
                    notification.nativeCode,
                  )) &&
                ((retry !== undefined &&
                  input.failureMessage !== undefined &&
                  input.failureMessage === retry.nativeDetails &&
                  codexTerminalFailureClass(retry.errorInfo, retry.nativeCode) ===
                    "transport_error") ||
                  (notification?.failure.class === "transport_error" &&
                    input.failureMessage === notification.nativeMessage))
              ) {
                failure = { ...failure, class: "transport_error" };
              }
              const failureItemId = codexFailureItemId(input.context);
              const matchesNotification =
                previousFailure &&
                (failure === previousFailure.failure ||
                  (!completionHasClass &&
                    (input.failureMessage === previousFailure.nativeMessage ||
                      input.failureMessage === previousFailure.failure.message)));
              const httpStatus =
                codexErrorHttpStatus(input.failureErrorInfo) ??
                (matchesNotification ? codexErrorHttpStatus(previousFailure.errorInfo) : null);
              return {
                type: "turn.terminal",
                driver: CODEX_PROVIDER,
                providerThreadId: input.context.providerThread.id,
                providerTurnId: input.context.providerTurnId,
                runOrdinal: input.context.input.runOrdinal,
                failureItemOrdinal: yield* resolveItemOrdinal(
                  input.context,
                  codexFailureItemKey(input.context),
                ),
                ...(failureItemId === undefined ? {} : { failureItemId }),
                status: terminalStatus,
                ...(httpStatus === 429 ? { rateLimited: true } : {}),
                failure:
                  failure.class === "usage_limit"
                    ? {
                        ...failure,
                        resetAt: failureResetAt(failure, yield* Ref.get(rateLimitSnapshot), {
                          failedAt: input.completedAt,
                          zone: codexZone,
                        }),
                      }
                    : failure,
                ...(input.providerRetry === undefined
                  ? {}
                  : {
                      retry: input.providerRetry.retry,
                      retryStartedAt: input.providerRetry.startedAt,
                    }),
                threadDisposition: "reusable",
              };
            }
            return {
              type: "turn.terminal",
              driver: CODEX_PROVIDER,
              providerThreadId: input.context.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              runOrdinal: input.context.input.runOrdinal,
              status: terminalStatus,
              failure: null,
              ...(input.promptDropped === true ? { promptDropped: true } : {}),
              ...(input.context.hookStopReason !== undefined
                ? { reason: input.context.hookStopReason }
                : {}),
              threadDisposition: "reusable",
            };
          },
        );

        const publishRootTerminal = Effect.fnUntraced(function* (
          context: ActiveCodexTurnContext,
          event: CodexRootTerminalEvent,
        ) {
          let current = event;
          if (event.status === "failed" && context.latestProviderFailure?.needsQuotaCheck) {
            // A stalled 429 alone is inconclusive. Use the latest allowance after the account read.
            const limit = activeCodexUsageLimit(
              yield* Ref.get(rateLimitSnapshot),
              yield* DateTime.now,
            );
            current = {
              ...event,
              failure: limit
                ? { ...event.failure, class: "usage_limit", resetAt: limit.resetAt }
                : makeProviderFailure({
                    class: "provider_error",
                    code: event.failure.code,
                    message: `The provider rate-limited the request and the retry timed out.\n${event.failure.message}`,
                    retryable: false,
                  }),
            };
          } else if (event.status === "failed" && event.failure.class === "usage_limit") {
            current = {
              ...event,
              failure: {
                ...event.failure,
                resetAt:
                  event.failure.resetAt ??
                  failureResetAt(event.failure, yield* Ref.get(rateLimitSnapshot)),
              },
            };
          }
          yield* emitProviderEvent(current);
          if (current.status === "failed" && current.failure.class === "usage_limit") {
            const item = makeProviderFailureTurnItem({
              ...(current.failureItemId === undefined ? {} : { id: current.failureItemId }),
              driver: CODEX_PROVIDER,
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId: context.input.rootNodeId,
              providerThreadId: current.providerThreadId,
              providerTurnId: current.providerTurnId,
              itemOrdinal: current.failureItemOrdinal,
              failure: current.failure,
              occurredAt: yield* DateTime.now,
            });
            yield* Ref.update(limitedTurnItems, (items) =>
              new Map(items).set(context.providerThread.id, item),
            );
          }
        });

        const emitRootTerminal = Effect.fnUntraced(function* (
          context: ActiveCodexTurnContext,
          event: CodexRootTerminalEvent,
        ) {
          let awaitsReset = false;
          if (event.status === "failed" && context.latestProviderFailure?.needsQuotaCheck) {
            const limit = activeCodexUsageLimit(
              yield* Ref.get(rateLimitSnapshot),
              yield* DateTime.now,
            );
            awaitsReset = limit?.resetAt == null;
          } else if (event.status === "failed" && event.failure.class === "usage_limit") {
            // The account read only reports the ordinary allowance, never a sharing cap's reset.
            awaitsReset =
              event.failure.resetAt == null &&
              !classifyCodexManagedError(event.failure.code)?.usageLimit &&
              codexUsageLimitResetAt(yield* Ref.get(rateLimitSnapshot)) === null;
          }
          if (!awaitsReset) yield* publishRootTerminal(context, event);
          const continued = continuedRuns.get(context.providerTurnId) ?? [context];
          if (event.status !== "completed") {
            yield* Ref.update(
              terminalizedNonCompletedNativeTurns,
              (nativeTurns) =>
                new Set([...nativeTurns, ...continued.map((turn) => turn.nativeTurnId)]),
            );
          }
          for (const turn of continued) {
            continuedRuns.delete(turn.providerTurnId);
          }
          const nativeThreadId = context.providerThread.nativeThreadRef?.nativeId;
          const rootProviderThread =
            nativeThreadId == null ? undefined : rootProviderThreads.get(nativeThreadId);
          if (nativeThreadId != null && rootProviderThread !== undefined) {
            setRootProviderThread(nativeThreadId, { ...rootProviderThread, status: "idle" });
          }
          // Notification handlers block response routing, so the read and terminal get a fiber.
          if (awaitsReset) {
            yield* readUsageLimitReset.pipe(
              Effect.andThen(
                turnTerminalizationPermit.withPermits(1)(publishRootTerminal(context, event)),
              ),
              Effect.forkIn(scope, { startImmediately: true }),
            );
          }
        });

        const emitOrDeferRootTerminal = Effect.fn("CodexAdapter.emitOrDeferRootTerminal")(
          function* (input: {
            readonly context: ActiveCodexTurnContext;
            readonly nativeTurnId: string;
            readonly status: OrchestrationV2ProviderTurn["status"];
            readonly completedAt: DateTime.Utc;
            readonly promptDropped?: true;
            readonly failureMessage?: string;
            readonly failureErrorInfo?: CodexErrorInfo;
            readonly providerRetry?: ActiveCodexProviderRetry;
            readonly goalHoldTurn?: OrchestrationV2ProviderTurn;
          }) {
            const event = yield* makeRootTerminalEvent(input);
            const hasActiveDescendants = Array.from((yield* Ref.get(activeTurns)).values()).some(
              (candidate) => isContinuedRunDescendant(candidate, input.context),
            );
            // Failed roots leave native children working and must settle without them.
            // Interrupted roots wait for descendants because Stop interrupts the whole lineage.
            if (event.status === "failed" && hasActiveDescendants) {
              yield* emitRootTerminal(input.context, { ...event, childTurnsContinue: true });
              return;
            }
            if (event.status !== "completed" && hasActiveDescendants) {
              yield* Ref.update(deferredRootTerminals, (current) => {
                const updated = new Map(current);
                updated.set(input.nativeTurnId, { context: input.context, event });
                return updated;
              });
              return;
            }
            const nativeThreadId = input.context.providerThread.nativeThreadRef?.nativeId;
            if (
              input.goalHoldTurn !== undefined &&
              event.status === "completed" &&
              nativeThreadId != null
            ) {
              const hasPendingWake = (yield* mcpSessions.read(input.context.input.threadId))
                ?.hasPendingWake;
              // Decided under the permit before the hold exists, so no continuation can adopt it first.
              const waitsForWake = hasPendingWake === undefined ? false : yield* hasPendingWake;
              goalHolds.set(nativeThreadId, {
                context: input.context,
                event,
                completedTurn: input.goalHoldTurn,
                next: yield* Deferred.make<ActiveCodexTurnContext | undefined>(),
              });
              // A continuation turn would only report that the awaited work is still running.
              const claimed = waitsForWake ? claimGoalHold(nativeThreadId, event) : undefined;
              if (claimed !== undefined) {
                yield* pauseClaimedGoal(nativeThreadId, claimed, true).pipe(Effect.forkIn(scope));
                return;
              }
              yield* Effect.sleep(CODEX_GOAL_CONTINUATION_GRACE).pipe(
                Effect.andThen(
                  Effect.suspend(() => {
                    const hold = claimGoalHold(nativeThreadId, event);
                    return hold === undefined
                      ? Effect.void
                      : pauseClaimedGoal(nativeThreadId, hold, false);
                  }),
                ),
                Effect.andThen(
                  turnTerminalizationPermit.withPermits(1)(releaseGoalHold(nativeThreadId, event)),
                ),
                // The grace window starts when the turn completes, not when the fiber is scheduled.
                Effect.forkIn(scope, { startImmediately: true }),
              );
              return;
            }
            yield* emitRootTerminal(input.context, event);
          },
        );

        // A goal must not read as active once its run ends. Claiming the hold first
        // makes a turn Codex starts during the pause an orphan, which is stopped.
        const claimGoalHold = (nativeThreadId: string, expected: CodexRootTerminalEvent) => {
          const hold = goalHolds.get(nativeThreadId);
          if (
            hold?.event !== expected ||
            goalStops.has(nativeThreadId) ||
            goalsByNativeThread.get(nativeThreadId)?.status !== "active"
          ) {
            return undefined;
          }
          goalHolds.delete(nativeThreadId);
          // Keeps a turn Codex starts before settlement an orphan once the goal reads paused.
          goalStops.set(nativeThreadId, (goalStops.get(nativeThreadId) ?? 0) + 1);
          return hold;
        };

        const pauseClaimedGoal = Effect.fnUntraced(function* (
          nativeThreadId: string,
          hold: CodexGoalHold,
          waitsForWake: boolean,
        ) {
          if (!waitsForWake) {
            yield* Effect.logWarning("orchestration-v2.codex-goal-continuation-expired", {
              nativeThreadId,
            });
          }
          yield* client
            .request("thread/goal/set", { threadId: nativeThreadId, status: "paused" })
            .pipe(
              // The hold is already claimed, so an unanswered pause must not keep the run open.
              Effect.timeout("10 seconds"),
              Effect.flatMap(({ goal }) => {
                goalsByNativeThread.set(nativeThreadId, providerGoalFromCodex(goal));
                if (waitsForWake && goal.status === "paused")
                  goalsPausedForWake.add(nativeThreadId);
                return emitGoalUpdate(nativeThreadId);
              }),
              Effect.catch((cause) =>
                Effect.logWarning("orchestration-v2.codex-goal-pause-failed", { cause }),
              ),
              Effect.ensuring(
                turnTerminalizationPermit.withPermits(1)(settleGoalHold(hold, "completed")),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  const stops = (goalStops.get(nativeThreadId) ?? 1) - 1;
                  if (stops > 0) goalStops.set(nativeThreadId, stops);
                  else goalStops.delete(nativeThreadId);
                }),
              ),
            );
        });

        /** Hold the terminalization permit and remove the goalHolds entry before calling. */
        const settleGoalHold = Effect.fnUntraced(function* (
          hold: CodexGoalHold,
          status: "completed" | "interrupted",
        ) {
          yield* emitProviderEvent({
            type: "provider_turn.updated",
            driver: CODEX_PROVIDER,
            threadId: hold.context.projectionThreadId,
            providerTurn: hold.completedTurn,
          });
          yield* emitRootTerminal(hold.context, { ...hold.event, status });
          yield* Deferred.succeed(hold.next, undefined);
          const nativeThreadId = hold.context.providerThread.nativeThreadRef?.nativeId;
          if (status === "completed" && nativeThreadId != null) {
            yield* samplePromptSuggestion(
              hold.context,
              nativeThreadId,
              hold.context.nativeTurnId,
            ).pipe(Effect.forkIn(scope));
          }
        });

        const releaseGoalHold = Effect.fnUntraced(function* (
          nativeThreadId: string,
          expected?: CodexRootTerminalEvent,
        ) {
          const hold = goalHolds.get(nativeThreadId);
          if (hold === undefined || goalStops.has(nativeThreadId)) return;
          if (expected !== undefined && hold.event !== expected) return;
          goalHolds.delete(nativeThreadId);
          yield* settleGoalHold(hold, "completed");
        });

        const flushReadyRootTerminals = Effect.fn("CodexAdapter.flushReadyRootTerminals")(
          function* () {
            const activeTurnContexts = Array.from((yield* Ref.get(activeTurns)).values());
            const readyEvents = yield* Ref.modify(deferredRootTerminals, (current) => {
              const updated = new Map(current);
              const ready: Array<{
                context: ActiveCodexTurnContext;
                event: CodexRootTerminalEvent;
              }> = [];
              for (const [nativeTurnId, deferred] of current) {
                if (
                  !activeTurnContexts.some((candidate) =>
                    isContinuedRunDescendant(candidate, deferred.context),
                  )
                ) {
                  updated.delete(nativeTurnId);
                  ready.push(deferred);
                }
              }
              return [ready, updated] as const;
            });
            for (const ready of readyEvents) {
              yield* emitRootTerminal(ready.context, ready.event);
            }
          },
        );

        const projectGeneratedImages = Effect.fn("CodexAdapter.projectGeneratedImages")(function* (
          context: ActiveCodexTurnContext,
          nativeTurnId: string,
        ) {
          const state = imageTurns.get(nativeTurnId);
          const firstImageItemId = state?.saved.keys().next().value;
          if (state === undefined || firstImageItemId === undefined) return;
          const finalAnswer = state.answer;
          const text = appendGeneratedImageEmbeds(finalAnswer?.text ?? "", state.saved.values());
          if (text === (finalAnswer?.text ?? "")) {
            state.saved.clear();
            return;
          }
          const message = {
            id: finalAnswer?.id ?? `generated-image-message:${firstImageItemId}`,
            text,
            interrupted: finalAnswer?.interrupted === true,
          };
          state.answer = message;
          const artifacts = yield* buildAgentMessageArtifacts(context, message, true);
          yield* emitProviderEvent({
            type: "node.updated",
            driver: CODEX_PROVIDER,
            node: artifacts.node,
          });
          yield* emitProviderEvent({
            type: "message.updated",
            driver: CODEX_PROVIDER,
            message: artifacts.message,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CODEX_PROVIDER,
            turnItem: artifacts.turnItem,
          });
          state.saved.clear();
        });

        const interruptStalledRetry = Effect.fn("CodexAdapter.interruptStalledRetry")(function* (
          nativeThreadId: string,
          nativeTurnId: string,
        ) {
          yield* requestTurnInterrupt({ threadId: nativeThreadId, turnId: nativeTurnId }).pipe(
            Effect.timeout("10 seconds"),
            Effect.catch((cause) =>
              Effect.logWarning("orchestration-v2.codex-stalled-retry-interrupt-failed", {
                nativeThreadId,
                nativeTurnId,
                cause,
              }),
            ),
          );
        });

        const finalizeCodexTurn = (input: {
          readonly context: ActiveCodexTurnContext;
          readonly nativeTurnId: string;
          readonly status: OrchestrationV2ProviderTurn["status"];
          readonly completedAt: DateTime.Utc;
          readonly promptDropped?: true;
          readonly failureMessage?: string;
          readonly failureErrorInfo?: CodexErrorInfo;
          readonly continueRun?: boolean;
          readonly reportedAgentItemIds?: ReadonlySet<string>;
          readonly stalledRetry?: {
            readonly state: ActiveCodexProviderRetry;
            readonly failure: NonNullable<ActiveCodexTurnContext["latestProviderFailure"]>;
          };
        }) =>
          // Turn continuation already holds the permit across finalization and restart.
          (input.continueRun ? Function.identity : turnTerminalizationPermit.withPermits(1))(
            Effect.gen(function* () {
              const current = (yield* Ref.get(activeTurns)).get(input.nativeTurnId);
              if (current !== input.context) {
                return;
              }
              const nativeThreadId = input.context.providerThread.nativeThreadRef?.nativeId;
              let interruptAfterFinalize: Effect.Effect<void> | undefined;
              if (input.stalledRetry !== undefined) {
                // Checked under the permit so item/started cannot clear the retry mid-finalize.
                const retries = yield* Ref.get(providerRetries);
                if (
                  retries.get(input.context.providerTurnId) !== input.stalledRetry.state ||
                  (yield* Ref.get(interruptingNativeTurns)).has(input.nativeTurnId)
                )
                  return;
                if (nativeThreadId != null) {
                  const interrupt = interruptStalledRetry(nativeThreadId, input.nativeTurnId);
                  // The next prompt must wait for turn/completed, even when we can interrupt now.
                  const queued =
                    input.context.nativeStartReady !== undefined &&
                    !(yield* Deferred.isDone(input.context.nativeStartReady));
                  orphanTurns.set(nativeThreadId, {
                    nativeTurnId: input.nativeTurnId,
                    ended: yield* Deferred.make<void>(),
                    ...(queued ? { onStart: interrupt } : {}),
                  });
                  if (!queued) interruptAfterFinalize = interrupt;
                }
                input.context.latestProviderFailure ??= input.stalledRetry.failure;
              }
              input.context.fileChangeKindsByItem.clear();
              for (const pending of (yield* Ref.get(pendingRuntimeRequests)).values()) {
                if (
                  pending.type === "user_input" &&
                  pending.request.providerTurnId === input.context.providerTurnId
                ) {
                  yield* cancelUserInput(pending);
                }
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
              if (
                providerRetry !== undefined &&
                !input.continueRun &&
                (providerRetry.context !== undefined ||
                  input.status !== "failed" ||
                  input.context.subagent !== null)
              ) {
                yield* emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CODEX_PROVIDER,
                  turnItem: codexRetryTurnItem(
                    input.context,
                    providerRetry,
                    input.status === "failed" &&
                      providerRetry.context !== input.context &&
                      providerRetry.context !== undefined
                      ? "interrupted"
                      : providerTurnStatusToTerminal(input.status),
                    input.completedAt,
                  ),
                });
              }
              if (input.status !== "completed" && !input.continueRun) {
                yield* Ref.update(terminalizedNonCompletedNativeTurns, (current) => {
                  const updated = new Set(current);
                  for (const turn of continuedRuns.get(input.context.providerTurnId) ?? [
                    input.context,
                  ])
                    updated.add(turn.nativeTurnId);
                  return updated;
                });
              }
              // Replies still buffered at turn end never completed; one a later reply superseded
              // (as after a silent stream retry) is dropped, while the latest and async ones stay.
              const latestReply = input.context.latestAgentMessageId;
              yield* agentMessageDeltas.flushTurn(input.nativeTurnId, (id) =>
                !input.reportedAgentItemIds?.has(id) &&
                latestReply !== undefined &&
                id !== latestReply &&
                !input.context.asyncMessageIds.has(id)
                  ? "discard"
                  : "complete",
              );
              yield* reasoningDeltas.flushTurn(input.nativeTurnId);
              yield* planDeltas.flushTurn(input.nativeTurnId);
              for (const [key, part] of reasoningParts) {
                if (part.turnId === input.nativeTurnId) reasoningParts.delete(key);
              }
              // Failed compaction can end the turn without item/completed.
              for (const nativeItemId of input.context.compactionStartUsage.keys()) {
                yield* emitCompactionItem(
                  input.context,
                  nativeItemId,
                  providerTurnStatusToTerminal(input.status),
                  input.completedAt,
                );
              }
              yield* projectGeneratedImages(input.context, input.nativeTurnId);
              if (input.status !== "completed") {
                yield* clearImageWork(input.context);
              } else {
                const images = imageTurns.get(input.nativeTurnId);
                if (images !== undefined) {
                  yield* emitImageWorkState(input.context, images.running.size > 0);
                }
              }
              const activation =
                nativeThreadId == null ? undefined : goalActivations.get(nativeThreadId);
              const holdsForGoal =
                input.context.subagent === null &&
                input.status === "completed" &&
                nativeThreadId != null &&
                (goalsByNativeThread.get(nativeThreadId)?.status === "active" ||
                  (activation !== undefined && !activation.stopped));
              const executedModel = reportedTurnModel(nativeThreadId ?? "", input.nativeTurnId);
              const completedTurn: OrchestrationV2ProviderTurn = {
                id: input.context.providerTurnId,
                providerThreadId: input.context.providerThread.id,
                nodeId: input.context.providerNodeId,
                runAttemptId:
                  input.context.subagent === null ? input.context.input.attemptId : null,
                nativeTurnRef: {
                  driver: CODEX_PROVIDER,
                  nativeId: input.nativeTurnId,
                  strength: "strong",
                },
                ordinal: input.context.providerTurnOrdinal,
                status: input.status,
                startedAt: input.context.startedAt,
                completedAt: input.completedAt,
                ...(input.promptDropped === true ? { promptDropped: true } : {}),
                turnTokenUsage: completeCodexTurnTokenUsage(
                  usageStateForThread(
                    input.context.providerThread.nativeThreadRef?.nativeId ??
                      String(input.context.providerThread.id),
                  ),
                  input.nativeTurnId,
                  input.status === "completed",
                  executedModel,
                ),
                ...(executedModel === undefined ? {} : { model: executedModel }),
              };
              if (input.context.subagent !== null) {
                // If the parent and its subagent task have already ended, the provider turn's
                // terminal update can close the subscription. Publish both nodes before it.
                yield* emitProviderEvent({
                  type: "node.updated",
                  driver: CODEX_PROVIDER,
                  node: {
                    id: input.context.providerNodeId,
                    threadId: input.context.projectionThreadId,
                    runId: null,
                    parentNodeId: null,
                    rootNodeId: input.context.rootNodeId,
                    kind: "root_turn",
                    status: input.status,
                    countsForRun: false,
                    providerThreadId: input.context.providerThread.id,
                    providerTurnId: input.context.providerTurnId,
                    nativeItemRef: input.context.subagent.task.nativeTaskRef,
                    runtimeRequestId: null,
                    checkpointScopeId: null,
                    startedAt: input.context.providerNodeStartedAt,
                    completedAt: input.completedAt,
                  },
                });
                yield* emitProviderEvent({
                  type: "provider_thread.updated",
                  driver: CODEX_PROVIDER,
                  providerThread: {
                    ...input.context.providerThread,
                    status: "idle",
                    updatedAt: input.completedAt,
                  },
                });
                yield* emitProviderEvent({
                  type: "node.updated",
                  driver: CODEX_PROVIDER,
                  node: {
                    id: input.context.subagent.subagentNodeId,
                    threadId: input.context.subagent.parentContext.projectionThreadId,
                    runId: input.context.subagent.parentContext.projectionRunId,
                    parentNodeId: input.context.subagent.parentContext.itemParentNodeId,
                    rootNodeId: input.context.subagent.parentContext.rootNodeId,
                    kind: "subagent",
                    status: input.status,
                    countsForRun: false,
                    providerThreadId: input.context.providerThread.id,
                    providerTurnId: input.context.subagent.parentContext.providerTurnId,
                    nativeItemRef: input.context.subagent.task.nativeTaskRef,
                    runtimeRequestId: null,
                    checkpointScopeId: null,
                    startedAt: input.context.subagent.startedAt,
                    completedAt: input.completedAt,
                  },
                });
              }
              if (!holdsForGoal) {
                yield* emitProviderEvent({
                  type: "provider_turn.updated",
                  driver: CODEX_PROVIDER,
                  threadId: input.context.projectionThreadId,
                  providerTurn: completedTurn,
                });
              }
              if (input.context.subagent !== null) {
                yield* emitSubagentTaskUpdate({
                  subagent: input.context.subagent,
                  status: input.status,
                  completedAt: input.completedAt,
                });
                // Codex does not wake a completed parent turn, leaving child results unread.
                // Only direct children wake an idle root turn; grandchildren report to their
                // own parent, and running root turns receive results natively.
                const parent = input.context.subagent.parentContext;
                const parentNativeThreadId = parent.providerThread.nativeThreadRef?.nativeId;
                if (
                  continuationRequests !== undefined &&
                  parent.subagent === null &&
                  (input.status === "completed" || input.status === "failed") &&
                  !(yield* Ref.get(interruptingNativeTurns)).has(input.nativeTurnId) &&
                  !(yield* Ref.get(terminalizedNonCompletedNativeTurns)).has(parent.nativeTurnId) &&
                  (parentNativeThreadId == null || !turnContinuations.has(parentNativeThreadId)) &&
                  ![...(yield* Ref.get(activeTurns)).values()].some(
                    (active) =>
                      active.subagent === null &&
                      active.providerThread.id === parent.providerThread.id,
                  )
                ) {
                  const task = input.context.subagent.task;
                  yield* continuationRequests.offer({
                    threadId: parent.projectionThreadId,
                    providerThreadId: parent.providerThread.id,
                    driver: CODEX_PROVIDER,
                    detail: codexNativeSubagentDetail(task),
                    // The detail is the whole wake; Codex buffers no output for it.
                    delivery: "message_text",
                    notification: backgroundWorkNotification([
                      {
                        kind: "subagent",
                        label: codexNativeSubagentLabel(task),
                        outcome: input.status,
                        childThreadId: input.context.subagent.childThreadId,
                      },
                    ]),
                  });
                }
              }
              if (input.status === "interrupted" || input.status === "failed") {
                yield* terminalizeRunningCommandItems(
                  input.context,
                  input.nativeTurnId,
                  input.status,
                  input.completedAt,
                );
                yield* terminalizeMcpCaptures(input.context, input.nativeTurnId);
              }
              const unfinishedToolStatus: "cancelled" | "interrupted" | "failed" =
                input.status === "interrupted" || input.status === "failed"
                  ? input.status
                  : "cancelled";
              // A completed turn does not establish whether an unfinished search succeeded.
              for (const item of input.context.runningWebSearchItems.values()) {
                const artifacts = yield* buildWebSearchArtifacts({
                  context: input.context,
                  item,
                  status: unfinishedToolStatus,
                  updatedAt: input.completedAt,
                });
                yield* emitProviderEvent({
                  type: "node.updated",
                  driver: CODEX_PROVIDER,
                  node: artifacts.node,
                });
                yield* emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CODEX_PROVIDER,
                  turnItem: artifacts.turnItem,
                });
              }
              input.context.runningWebSearchItems.clear();
              for (const item of input.context.runningFileChangeItems.values()) {
                yield* emitFileChangeArtifacts(input.context, item, {
                  status: unfinishedToolStatus,
                  updatedAt: input.completedAt,
                });
              }
              input.context.runningFileChangeItems.clear();
              yield* terminalizeRunningDynamicTools(
                input.context,
                input.nativeTurnId,
                unfinishedToolStatus,
                input.completedAt,
                input.status === "interrupted" || input.status === "failed",
              );
              if (input.context.subagent === null && !input.continueRun) {
                yield* emitOrDeferRootTerminal({
                  ...input,
                  ...(providerRetry === undefined ? {} : { providerRetry }),
                  ...(holdsForGoal ? { goalHoldTurn: completedTurn } : {}),
                });
              }
              const waiter = (yield* Ref.get(turnWaiters)).get(input.nativeTurnId);
              if (waiter !== undefined) {
                yield* Deferred.succeed(waiter, undefined);
              }
              const interruptInProgress = (yield* Ref.get(interruptingNativeTurns)).has(
                input.nativeTurnId,
              );
              const retainSettledContext =
                input.status === "completed" &&
                (yield* turnHasRetainedBackgroundWork(input.nativeTurnId));
              // A held goal predicts when settleGoalHold completes it.
              if (
                input.status === "completed" &&
                input.context.subagent === null &&
                !input.continueRun &&
                !holdsForGoal &&
                nativeThreadId != null
              ) {
                yield* samplePromptSuggestion(
                  input.context,
                  nativeThreadId,
                  input.nativeTurnId,
                ).pipe(Effect.forkIn(scope));
              }
              if (retainSettledContext) {
                yield* Ref.update(settledTurns, (current) => {
                  const updated = new Map(current);
                  updated.set(input.nativeTurnId, input.context);
                  return updated;
                });
                // Recheck after recording settlement; background work may have finished before a settled turn existed to release.
                yield* releaseSettledTurnIfIdle(input.nativeTurnId);
                const commands = (yield* Ref.get(runningCommandItemsByTurn)).get(
                  input.nativeTurnId,
                );
                if (nativeThreadId != null && commands !== undefined && commands.size > 0) {
                  // Fork requests off the notification reader so it can read their responses.
                  yield* settleExitedCommandItems(nativeThreadId, input.nativeTurnId).pipe(
                    Effect.forkIn(scope, { startImmediately: true }),
                  );
                }
              }
              yield* Ref.update(activeTurns, (current) => {
                const updated = new Map(current);
                updated.delete(input.nativeTurnId);
                return updated;
              });
              if (input.context.nativeStartReady !== undefined) {
                yield* Deferred.succeed(input.context.nativeStartReady, undefined);
              }
              if (!input.continueRun && input.context.turnRetryPending !== undefined) {
                yield* Deferred.succeed(input.context.turnRetryPending, undefined);
              }
              yield* flushReadyRootTerminals();
              if (!retainSettledContext && !interruptInProgress) {
                yield* Ref.update(runningCommandItemsByTurn, (current) => {
                  if (!current.has(input.nativeTurnId)) {
                    return current;
                  }
                  const updated = new Map(current);
                  updated.delete(input.nativeTurnId);
                  return updated;
                });
                yield* publishAwaitedCommandRosters();
                yield* Ref.update(runningDynamicToolsByTurn, (current) => {
                  if (!current.has(input.nativeTurnId)) {
                    return current;
                  }
                  const updated = new Map(current);
                  updated.delete(input.nativeTurnId);
                  return updated;
                });
              }
              if (!retainSettledContext) {
                imageTurns.delete(input.nativeTurnId);
              }
              return interruptAfterFinalize;
            }),
          );

        const watchProviderRetry = Effect.fn("CodexAdapter.watchProviderRetry")(
          function* (context: ActiveCodexTurnContext, state: ActiveCodexProviderRetry) {
            // Both retry notices and replacement turns keep the original deadline.
            yield* Effect.sleep(retryRemainingMs(state, yield* DateTime.now));
            const generic429 =
              state.failure.class === "transport_error" &&
              state.failure.code === state.nativeCode &&
              codexErrorHttpStatus(state.errorInfo) === 429;
            const quotaMessage =
              generic429 && /\byou['’]ve hit your usage limit\b/i.test(state.failure.message);
            const interrupt = yield* finalizeCodexTurn({
              context,
              nativeTurnId: context.nativeTurnId,
              status: "failed",
              completedAt: yield* DateTime.now,
              stalledRetry: {
                state,
                failure: {
                  nativeMessage: state.nativeMessage,
                  nativeCode: state.nativeCode,
                  ...(state.errorInfo === undefined ? {} : { errorInfo: state.errorInfo }),
                  needsQuotaCheck: generic429 && !quotaMessage,
                  failure: {
                    ...state.failure,
                    retryable: false,
                    ...(quotaMessage ? { class: "usage_limit" } : {}),
                  },
                },
              },
            });
            if (interrupt !== undefined) yield* interrupt;
          },
          Effect.forkIn(scope, { startImmediately: true }),
        );

        // Continue persisted history with empty input instead of resending the user message.
        const retryTerminalFailure = Effect.fn("CodexAdapter.retryTerminalFailure")(function* (
          terminal: Parameters<typeof finalizeCodexTurn>[0],
        ) {
          const context = terminal.context;
          const code =
            terminal.failureErrorInfo == null
              ? context.latestProviderFailure?.nativeCode
              : codexErrorInfoCode(terminal.failureErrorInfo);
          if (
            terminal.status !== "failed" ||
            context.subagent !== null ||
            (context.input.message.attachments.length === 0 &&
              context.input.message.text.trim().toLowerCase() === "/compact")
          )
            return false;

          const message = terminal.failureMessage ?? context.latestProviderFailure?.nativeMessage;
          const lateInterrupt =
            code === "other" &&
            // Empty continuations have no prompt to acknowledge. Only the first
            // retry can rely on a recorded prompt alone.
            context.promptPending !== true &&
            (context.modelOutputSinceLateInterrupt === true ||
              (context.turnRetryAttempts?.lateInterrupt === undefined &&
                context.promptPending === false)) &&
            Option.isSome(decodeLateInterrupt(message));
          if (code !== "serverOverloaded" && !lateInterrupt) return false;
          const reason = lateInterrupt ? "lateInterrupt" : "capacity";
          const maxAttempts = lateInterrupt
            ? CODEX_LATE_INTERRUPT_MAX_RETRIES
            : CODEX_CAPACITY_MAX_RETRIES;

          return yield* turnTerminalizationPermit.withPermits(1)(
            Effect.gen(function* () {
              if ((yield* Ref.get(activeTurns)).get(terminal.nativeTurnId) !== context) return true;
              if (context.turnRetryPending !== undefined) return true;
              const attempt = (context.turnRetryAttempts?.[reason] ?? 0) + 1;
              const backoff = Math.min(2_000 * 2 ** (attempt - 1), 30_000);
              const retryDelayMs =
                reason === "capacity" &&
                context.input.message.createdBy === "agent" &&
                isDelegatedAppThread(context.input.appThread)
                  ? Math.min(30_000, backoff + (yield* Random.nextIntBetween(0, 1_000)))
                  : backoff;
              const now = yield* DateTime.now;
              const previous = (yield* Ref.get(providerRetries)).get(context.providerTurnId);
              if (
                attempt > maxAttempts ||
                (previous !== undefined && retryRemainingMs(previous, now) <= retryDelayMs) ||
                (yield* Ref.get(interruptingNativeTurns)).has(terminal.nativeTurnId)
              )
                return false;

              context.turnRetryAttempts = { ...context.turnRetryAttempts, [reason]: attempt };
              const pending = yield* Deferred.make<ActiveCodexTurnContext | undefined>();
              context.turnRetryPending = pending;
              const state: ActiveCodexProviderRetry = {
                context: previous?.context ?? context,
                nativeMessage: message ?? "Selected model is at capacity.",
                nativeCode: code,
                failure: makeProviderFailure({
                  message:
                    context.latestProviderFailure?.failure.message ?? terminal.failureMessage,
                  code,
                  class: "provider_error",
                  retryable: true,
                }),
                retry: { attempt, maxAttempts, retryDelayMs },
                itemOrdinal:
                  previous?.itemOrdinal ??
                  (yield* resolveItemOrdinal(context, codexFailureItemKey(context))),
                id: previous === undefined ? codexFailureItemId(context) : previous.id,
                startedAt: previous?.startedAt ?? now,
              };
              yield* Ref.update(providerRetries, (current) =>
                new Map(current).set(context.providerTurnId, state),
              );
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CODEX_PROVIDER,
                turnItem: codexRetryTurnItem(context, state, "running", now),
              });
              yield* Effect.sleep(retryDelayMs).pipe(
                Effect.andThen(
                  Effect.gen(function* () {
                    const nativeThreadId = yield* getNativeThreadId(context.providerThread);
                    const stop = yield* Deferred.make<
                      never,
                      ProviderAdapter.ProviderAdapterProtocolError
                    >();
                    const claimed = yield* turnTerminalizationPermit.withPermits(1)(
                      Effect.gen(function* () {
                        if (
                          (yield* Ref.get(activeTurns)).get(terminal.nativeTurnId) !== context ||
                          goalStops.has(nativeThreadId) ||
                          (yield* Ref.get(interruptingNativeTurns)).has(terminal.nativeTurnId)
                        )
                          return false;
                        turnContinuations.set(nativeThreadId, {
                          context,
                          retry: state,
                          stop,
                          unloaded: Deferred.makeUnsafe(),
                        });
                        yield* finalizeCodexTurn({ ...terminal, continueRun: true });
                        return true;
                      }),
                    );
                    if (!claimed) return;
                    // Notifications before the RPC response also take the terminalization permit.
                    yield* startNativeTurn(
                      {
                        ...context.input,
                        // A speed changed during the failed attempt outlives the retry.
                        ...(context.appliedServiceTier === undefined
                          ? {}
                          : {
                              modelSelection: {
                                ...context.input.modelSelection,
                                options: [
                                  ...(context.input.modelSelection.options ?? []).filter(
                                    (option) =>
                                      option.id !== "serviceTier" && option.id !== "fastMode",
                                  ),
                                  { id: "serviceTier", value: context.appliedServiceTier },
                                ],
                              },
                            }),
                        providerTurnOrdinal: context.providerTurnOrdinal + 1,
                      },
                      [],
                    ).pipe(
                      Effect.catch((cause) =>
                        Effect.gen(function* () {
                          if (yield* Deferred.isDone(pending)) return;
                          const status = Deferred.isDoneUnsafe(stop) ? "interrupted" : "failed";
                          if (status === "failed") {
                            yield* Effect.logWarning(
                              "orchestration-v2.codex-turn-retry-start-failed",
                              {
                                providerTurnId: context.providerTurnId,
                                cause,
                              },
                            );
                          }
                          const completedAt = yield* DateTime.now;
                          yield* emitProviderEvent({
                            type: "turn_item.updated",
                            driver: CODEX_PROVIDER,
                            turnItem: codexRetryTurnItem(context, state, status, completedAt),
                          });
                          yield* Deferred.succeed(pending, undefined);
                          yield* turnTerminalizationPermit.withPermits(1)(
                            emitOrDeferRootTerminal({
                              ...terminal,
                              status,
                              completedAt,
                              providerRetry: state,
                            }),
                          );
                        }),
                      ),
                      Effect.ensuring(
                        Effect.sync(() => {
                          if (turnContinuations.get(nativeThreadId)?.context === context)
                            turnContinuations.delete(nativeThreadId);
                        }),
                      ),
                    );
                  }),
                ),
                Effect.forkIn(scope, { startImmediately: true }),
              );
              return true;
            }),
          );
        });

        yield* client.handleServerNotification("turn/completed", (payload) =>
          Effect.gen(function* () {
            const compacted = yield* Ref.modify(threadsAwaitingContextRestore, (current) => {
              if (!current.has(payload.threadId)) return [false, current] as const;
              const next = new Set(current);
              next.delete(payload.threadId);
              return [true, next] as const;
            });
            if (compacted && !compactionKeepsAdditionalContext)
              // Fork requests off the notification reader so it can read their responses.
              yield* restoreAdditionalContext(payload.threadId).pipe(
                Effect.forkIn(scope, { startImmediately: true }),
              );
            const context = (yield* Ref.get(activeTurns)).get(payload.turn.id);
            if (context === undefined) {
              return;
            }
            const nativeStatus = mapCodexTurnStatus(payload.turn.status);
            const status =
              nativeStatus === "completed" &&
              (yield* Ref.get(interruptingNativeTurns)).has(payload.turn.id)
                ? "interrupted"
                : nativeStatus;
            // Codex can acknowledge turn/start before recording the user message.
            const promptDropped =
              nativeStatus === "interrupted" &&
              context.promptPending === true &&
              !payload.turn.items.some((item) => item.type === "userMessage");
            const terminal = {
              context,
              nativeTurnId: payload.turn.id,
              status,
              completedAt: codexTimestamp(payload.turn.completedAt),
              reportedAgentItemIds: new Set(
                payload.turn.items
                  .filter((item) => item.type === "agentMessage")
                  .map(({ id }) => id),
              ),
              ...(promptDropped ? { promptDropped: true as const } : {}),
              ...(payload.turn.error?.message === undefined
                ? {}
                : {
                    failureMessage: payload.turn.error.message,
                    ...(payload.turn.error.codexErrorInfo == null
                      ? {}
                      : { failureErrorInfo: payload.turn.error.codexErrorInfo }),
                  }),
            };
            // Codex reports a tool that lost its helper only to the model, and completes the turn.
            if (context.subagent === null && status !== "interrupted" && (yield* programReplaced)) {
              yield* emitSystemNotice(
                context,
                `codex-program-replaced:${payload.turn.id}`,
                "Codex was updated outside T3 Code",
                "Send another message if a tool failed. Codex was updated.",
                "warning",
              );
            }
            if (!(yield* retryTerminalFailure(terminal))) yield* finalizeCodexTurn(terminal);
          }).pipe(
            // The retry watchdog can register an orphan while completion waits for the permit.
            Effect.ensuring(endOrphanTurn(payload.threadId, payload.turn.id)),
          ),
        );

        /** Settles a /goal turn that never reaches Codex. State changes reply through the goal row. */
        const completeGoalCommandTurn = Effect.fnUntraced(function* (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
          reply: string | null,
        ) {
          const now = yield* DateTime.now;
          const nativeId = `goal-command:${turnInput.attemptId}`;
          const context: ActiveCodexTurnContext = {
            input: turnInput,
            projectionAppThread: turnInput.appThread,
            projectionThreadId: turnInput.threadId,
            projectionRunId: turnInput.runId,
            nativeTurnId: nativeId,
            providerThread: turnInput.providerThread,
            providerTurnId: idAllocator.derive.providerTurn({
              driver: CODEX_PROVIDER,
              nativeTurnId: nativeId,
            }),
            providerTurnOrdinal: turnInput.providerTurnOrdinal,
            providerNodeId: turnInput.rootNodeId,
            providerNodeStartedAt: now,
            itemParentNodeId: turnInput.rootNodeId,
            rootNodeId: turnInput.rootNodeId,
            subagent: null,
            startedAt: now,
            itemPositions: new Map(),
            fileChangeKindsByItem: new Map(),
            messagePhases: new Map(),
            asyncMessageIds: new Set(),
            finalAnswerItemIds: new Set(),
            completedFinalAnswerTexts: new Set(),
            compactionStartUsage: new Map(),
            runningWebSearchItems: new Map(),
            runningFileChangeItems: new Map(),
          };
          const providerTurn = {
            id: context.providerTurnId,
            providerThreadId: turnInput.providerThread.id,
            nodeId: turnInput.rootNodeId,
            runAttemptId: turnInput.attemptId,
            nativeTurnRef: null,
            ordinal: turnInput.providerTurnOrdinal,
            status: "running",
            startedAt: now,
            completedAt: null,
          } satisfies OrchestrationV2ProviderTurn;
          yield* emitProviderEvent({
            type: "provider_turn.updated",
            driver: CODEX_PROVIDER,
            threadId: turnInput.threadId,
            providerTurn,
          });
          yield* rememberRootProviderThread(turnInput);
          if (reply !== null) {
            const artifacts = yield* buildAgentMessageArtifacts(
              context,
              { id: nativeId, text: reply },
              true,
            );
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CODEX_PROVIDER,
              node: artifacts.node,
            });
            yield* emitProviderEvent({
              type: "message.updated",
              driver: CODEX_PROVIDER,
              message: artifacts.message,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CODEX_PROVIDER,
              turnItem: artifacts.turnItem,
            });
          }
          yield* emitProviderEvent({
            type: "provider_turn.updated",
            driver: CODEX_PROVIDER,
            threadId: turnInput.threadId,
            providerTurn: { ...providerTurn, status: "completed", completedAt: now },
          });
          yield* emitRootTerminal(context, {
            type: "turn.terminal",
            driver: CODEX_PROVIDER,
            providerThreadId: turnInput.providerThread.id,
            providerTurnId: context.providerTurnId,
            runOrdinal: turnInput.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
        });

        const heldGoalTurn = (
          providerThread: OrchestrationV2ProviderThread,
          providerTurnId: ProviderTurnId,
        ) => {
          const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
          const hold = nativeThreadId == null ? undefined : goalHolds.get(nativeThreadId);
          return hold?.context.providerTurnId === providerTurnId && nativeThreadId != null
            ? { nativeThreadId, hold }
            : undefined;
        };

        /** Resolve Stop after pausing; Codex can settle or continue to a newer turn while pause is in flight. */
        const resolveGoalStopTarget = Effect.fnUntraced(function* (
          turnInput: ProviderAdapter.ProviderAdapterInterruptInput,
        ) {
          const goalThreadId = turnInput.providerThread.nativeThreadRef?.nativeId;
          if (goalThreadId == null) {
            return { turnInput, goalTurns: [] as ReadonlyArray<ActiveCodexTurnContext> };
          }
          goalStops.set(goalThreadId, (goalStops.get(goalThreadId) ?? 0) + 1);
          return yield* Effect.gen(function* () {
            // The run can settle while the pause is in flight, which drops its record.
            const requestedTurnId = latestRunTurnId(turnInput.providerTurnId);
            const heldBefore = goalHolds.get(goalThreadId)?.context;
            const turnsBefore = [
              ...(continuedRuns.get(requestedTurnId) ?? []),
              ...Array.from((yield* Ref.get(activeTurns)).values()).filter(
                (context) => context.providerTurnId === requestedTurnId,
              ),
              ...(heldBefore?.providerTurnId === requestedTurnId ? [heldBefore] : []),
            ];
            const activation = goalActivations.get(goalThreadId);
            if (activation !== undefined) activation.stopped = true;
            if (goalsByNativeThread.get(goalThreadId)?.status === "active") {
              yield* client
                .request("thread/goal/set", { threadId: goalThreadId, status: "paused" })
                .pipe(
                  // Leave time to interrupt the turn even if Codex never confirms the pause.
                  Effect.timeout("1 second"),
                  Effect.tap(({ goal }) =>
                    Effect.sync(() =>
                      goalsByNativeThread.set(goalThreadId, providerGoalFromCodex(goal)),
                    ),
                  ),
                  Effect.catch((cause) =>
                    Effect.logWarning("orchestration-v2.codex-goal-pause-failed", { cause }),
                  ),
                );
            }
            return yield* turnTerminalizationPermit.withPermits(1)(
              Effect.gen(function* () {
                const providerTurnId = latestRunTurnId(turnInput.providerTurnId);
                const hold = goalHolds.get(goalThreadId);
                const held = hold !== undefined && hold.context.providerTurnId === providerTurnId;
                const goalTurns: ReadonlyArray<ActiveCodexTurnContext> = Array.from(
                  new Set([
                    ...turnsBefore,
                    ...(continuedRuns.get(providerTurnId) ?? []),
                    ...(held ? [hold.context] : []),
                  ]),
                );
                if (!held) return { turnInput: { ...turnInput, providerTurnId }, goalTurns };
                goalHolds.delete(goalThreadId);
                yield* settleGoalHold(hold, "interrupted");
                return {
                  turnInput: { ...turnInput, providerTurnId, requestRuntimeRestart: true },
                  goalTurns,
                };
              }),
            );
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                const stops = (goalStops.get(goalThreadId) ?? 1) - 1;
                if (stops > 0) goalStops.set(goalThreadId, stops);
                else goalStops.delete(goalThreadId);
              }),
            ),
          );
        });

        // Codex refuses to resume a session archived elsewhere until it is unarchived, and
        // one it is still unloading after thread/unsubscribe until it emits thread/closed.
        const resumeNativeThread = Effect.fn("CodexAdapter.resumeNativeThread")(function* (
          threadId: string,
          mcpServerNames: CodexMcpServerNames,
          mcpSession: McpProviderSession.McpProviderSessionConfig | undefined,
          params: Record<string, unknown> & ReturnType<typeof codexThreadRuntimeParams>,
        ) {
          const loadId = loadedConfig.get(threadId)?.loadId ?? String(++loadSequence);
          const ownedParams = withListenerOwner(params, loadId);
          let startedLoad: McpProviderSessions.StartupLoad | undefined;
          const resume = Effect.acquireUseRelease(
            Effect.sync(() => {
              nativeResumesInFlight++;
              // MCP startup is reported before the resume is answered.
              startedLoad = beginMcpStartupLoad(threadId) ?? startedLoad;
            }),
            () => client.raw.request("thread/resume", { threadId, ...ownedParams }),
            () =>
              Effect.suspend(() => {
                nativeResumesInFlight--;
                if (nativeResumesInFlight > 0 || deferredThreadNames.size === 0) return Effect.void;
                // Read each name when it is sent: a newer rename may have replaced or sent it.
                return Effect.forEach(
                  [...deferredThreadNames.keys()],
                  (id) => {
                    const name = deferredThreadNames.get(id);
                    return name === undefined ? Effect.void : applyThreadName(id, name);
                  },
                  { discard: true },
                ).pipe(Effect.forkIn(scope), Effect.asVoid);
              }),
          );
          return yield* resume.pipe(
            Effect.catchTags({
              CodexAppServerRequestError: (cause) => {
                if (/\bsession \S+ is archived\b|\bcodex unarchive\b/i.test(cause.errorMessage)) {
                  return client.raw.request("thread/unarchive", { threadId }).pipe(
                    // The retried resume can still fail, and the thread is unarchived either way.
                    Effect.tap(() => Effect.sync(() => archivedThreads.delete(threadId))),
                    Effect.andThen(resume),
                  );
                }
                if (isCodexActiveWriterError(cause) && closingAppServers.size > 0) {
                  return Effect.forEach([...closingAppServers], Deferred.await, {
                    discard: true,
                  }).pipe(Effect.timeoutOption("10 seconds"), Effect.andThen(resume));
                }
                if (/\bthread \S+ is closing\b/i.test(cause.errorMessage)) {
                  const closing = threadClosings.get(threadId);
                  return (
                    closing === undefined
                      ? Effect.void
                      : Deferred.await(closing).pipe(Effect.timeoutOption("10 seconds"))
                  ).pipe(Effect.andThen(resume));
                }
                return Effect.fail(cause);
              },
            }),
            // A required MCP server that fails to start fails the resume after its report. Without
            // an answer from Codex the thread may still have loaded.
            Effect.tapError((cause) =>
              Effect.sync(() => {
                if (cause._tag === "CodexAppServerRequestError" && startedLoad !== undefined) {
                  startedLoad.ended = true;
                }
              }),
            ),
            Effect.tap(() =>
              Effect.sync(() => {
                archivedThreads.delete(threadId);
                recordLoad(
                  threadId,
                  mcpServerNames,
                  Object.hasOwn(params.config, "features.async_compaction"),
                  mcpSession,
                  loadId,
                );
              }),
            ),
            // A resume applies new settings without sending thread/settings/updated.
            Effect.tap((response) =>
              decodeCodexChildModel(response).pipe(
                Effect.flatMap((resumed) =>
                  resumed.thread.id === threadId
                    ? Effect.sync(() => reroutedThreads.delete(threadId)).pipe(
                        Effect.andThen(
                          updateSubagentSelection(
                            threadId,
                            resumed.model,
                            resumed.reasoningEffort,
                            resumed.serviceTier,
                          ),
                        ),
                      )
                    : Effect.void,
                ),
                Effect.ignore,
              ),
            ),
          );
        });

        /** Completes once the native thread is unloaded; Codex refuses a resume until then. */
        const unsubscribeNativeThread = Effect.fn("CodexAdapter.unsubscribeNativeThread")(
          function* (nativeThreadId: string) {
            // A resume may already wait on the pending entry; replacing it would strand that wait.
            const pending = threadClosings.get(nativeThreadId);
            const closing = pending ?? Deferred.makeUnsafe<void>();
            threadClosings.set(nativeThreadId, closing);
            const { status } = yield* client.request("thread/unsubscribe", {
              threadId: nativeThreadId,
            });
            if (status === "notLoaded" || (status === "notSubscribed" && pending === undefined)) {
              if (threadClosings.get(nativeThreadId) === closing) {
                threadClosings.delete(nativeThreadId);
                loadedConfig.delete(nativeThreadId);
                endMcpStartupLoad(nativeThreadId);
              }
              yield* Deferred.succeed(closing, undefined);
            }
            return closing;
          },
        );

        // Once sent, turn/start needs its own RPC deadline so a late answer still has an owner.
        const retryStopped = toProtocolError("Codex retry stopped before turn/start.");
        const retryExpired = () =>
          toProtocolError("Codex retry deadline elapsed before turn/start.");
        const withRetryDeadline = <A, E, R>(effect: Effect.Effect<A, E, R>, threadId: string) => {
          const continuation = turnContinuations.get(threadId);
          if (continuation === undefined) return effect;
          return Effect.flatMap(DateTime.now, (now) =>
            Effect.timeoutOrElse(effect, {
              duration: retryRemainingMs(continuation.retry, now),
              orElse: () => Effect.fail(retryExpired()),
            }),
          ).pipe(Effect.raceFirst(Deferred.await(continuation.stop)));
        };

        const prepareNativeTurn = Effect.fn("CodexAdapter.prepareNativeTurn")(
          function* (
            threadId: string,
            turnInput: ProviderAdapter.ProviderAdapterTurnInput,
            codexInput: ReadonlyArray<CodexSchema.V2UserInput>,
          ) {
            // A turn writes the rollout a "no rollout found" archive did not find.
            archivedThreads.delete(threadId);
            // A thread can reach its first turn without ensureThread or resumeThread, like a fork.
            if (!appThreadByNativeThread.has(threadId)) {
              appThreadByNativeThread.set(threadId, turnInput.threadId);
              yield* reportStartupPhase();
            }
            let mcpSession = yield* mcpSessions.read(turnInput.threadId);
            const models = adapterOptions.models === undefined ? [] : yield* adapterOptions.models;
            const config = yield* client
              .request("config/read", { cwd: turnInput.runtimePolicy.cwd, includeLayers: false })
              .pipe(
                Effect.map((response) => response.config),
                Effect.catch(() =>
                  Effect.logDebug("Codex config read failed.").pipe(Effect.as(undefined)),
                ),
                withAppServerDeadline("config/read"),
              );
            const configuredReasoningSummary = config?.model_reasoning_summary ?? undefined;
            const mcpServerNames = config === undefined ? undefined : codexMcpServerNames(config);
            const pinned = loadedConfig.get(threadId);
            const asyncCompaction = yield* backgroundCompactionEnabled;
            let reloadTools = false;
            if (
              pinned?.hasT3Mcp &&
              mcpSession !== undefined &&
              mcpServerNames !== undefined &&
              turnInput.resume !== true &&
              turnInput.restartContinuationOfRunId === undefined &&
              !turnContinuations.has(threadId) &&
              // Unloading ends commands and subagents that still run between turns, and new
              // gateway routes drop the MCP sessions they hold.
              !(yield* runtime.hasPendingBackgroundWorkForThread!(turnInput.providerThread))
            ) {
              if (mcpSession.refreshGatewayTools) {
                mcpSession = yield* mcpSession.refreshGatewayTools(turnInput.appThread);
              }
              reloadTools =
                mcpSession !== undefined &&
                pinned.toolsFingerprint !== (mcpSession.tools?.fingerprint ?? "");
            }
            // Reloading without the server list would lose the user's disabled MCP overrides.
            if (
              pinned !== undefined &&
              mcpServerNames !== undefined &&
              (pinned.backgroundCompaction !== asyncCompaction ||
                pinned.captain !== McpProviderSession.isCaptainSession(mcpSession) ||
                [...pinned.servers].some((name) => !mcpServerNames.all.includes(name)) ||
                reloadTools)
            ) {
              // Only a fresh load replaces the pinned MCP routes, or changes async compaction and
              // what a captain goes without.
              // Like withLoadedThread, resume with the thread's saved model and cwd.
              yield* unsubscribeNativeThread(threadId);
              loadedConfig.delete(threadId);
              const reloadedSession = yield* readThreadMcpSession(
                turnInput.threadId,
                turnInput.runtimePolicy.cwd,
                mcpServerNames,
              );
              yield* resumeNativeThread(threadId, mcpServerNames, reloadedSession, {
                excludeTurns: true,
                ...codexThreadRuntimeParams({
                  backgroundCompaction: asyncCompaction,
                  lateBackgroundCompaction: supportsCompactionThreshold,
                  mcpToolRefresh: supportsMcpToolRefresh,
                  threadId: turnInput.threadId,
                  mcpSession: reloadedSession,
                  mcpServerNames,
                  reasoningEffort: codexReasoningEffort(models, turnInput.modelSelection),
                }),
              }).pipe(withAppServerDeadline("thread/resume"));
            }
            const turnStartParams = yield* buildCodexTurnStartParams({
              cyberAccess: codexCyberAccess(models, turnInput.modelSelection.model),
              models,
              nativeThreadId: threadId,
              codexInput,
              runtimePolicy: turnInput.runtimePolicy,
              modelSelection: turnInput.modelSelection,
              hasT3Mcp: mcpSession !== undefined,
              captain: McpProviderSession.isCaptainSession(mcpSession),
              agentFeedback: turnInput.agentFeedback ?? "off",
              browserToolsAvailable: mcpSession?.browserToolsAvailable ?? true,
              deviceToolsAvailable: mcpSession?.capabilities?.has("device") ?? false,
              homeWidgetsAvailable: Option.exists(
                yield* Effect.serviceOption(FeatureFlags.FeatureFlags),
                (flags) => flags.homeWidgets,
              ),
              subscriptionSharing: adapterOptions.resolveRuntime !== undefined,
              ...(turnInput.appContext === undefined ? {} : { appContext: turnInput.appContext }),
              ...(configuredReasoningSummary === undefined ? {} : { configuredReasoningSummary }),
            });
            const pendingTurn = { turnInput, hasPrompt: codexInput.length > 0, startSent: false };
            yield* Ref.update(pendingRootTurns, (current) => {
              const updated = new Map(current);
              updated.set(threadId, pendingTurn);
              return updated;
            });
            yield* Ref.update(additionalContextByThread, (current) => {
              const next = new Map(current);
              if (turnStartParams.additionalContext)
                next.set(threadId, turnStartParams.additionalContext);
              else next.delete(threadId);
              return next;
            });
            // Completion can remove the old context while turn/start is in flight.
            const previousTurns = new Map([
              ...(yield* Ref.get(settledTurns)),
              ...(yield* Ref.get(activeTurns)),
            ]);
            return { pendingTurn, turnStartParams, previousTurns };
          },
          (effect, threadId) => withRetryDeadline(effect, threadId),
        );

        const startNativeTurn = Effect.fn("CodexAdapter.startNativeTurn")(
          function* (
            turnInput: ProviderAdapter.ProviderAdapterTurnInput,
            codexInput: ReadonlyArray<CodexSchema.V2UserInput>,
            // The turn continues the goal for a run a restart cut off, when the goal is still active.
            continuesRestartGoal = false,
          ) {
            const threadId = yield* getNativeThreadId(turnInput.providerThread);
            const { pendingTurn, turnStartParams, previousTurns } = yield* prepareNativeTurn(
              threadId,
              turnInput,
              codexInput,
            );
            const continuation = turnContinuations.get(threadId);
            // An orphan turn can start, and the goal can end or change, at any point before the
            // request. So this reads both again after each wait and marks the request sent in the
            // same step as the last read.
            let input = codexInput;
            let restartObjective: string | undefined;
            let offered = false;
            while (true) {
              if (continuation !== undefined) {
                if (retryRemainingMs(continuation.retry, yield* DateTime.now) === 0)
                  return yield* retryExpired();
                if (Deferred.isDoneUnsafe(continuation.stop)) return yield* retryStopped;
              }
              if (orphanTurns.has(threadId)) {
                yield* withRetryDeadline(awaitOrphanTurn(threadId), threadId);
                continue;
              }
              const goal = continuesRestartGoal ? goalsByNativeThread.get(threadId) : undefined;
              const activeGoal = goal?.status === "active" ? goal : undefined;
              if (activeGoal?.objective === restartObjective) {
                if (offered || turnInput.onPromptOffer === undefined) break;
                offered = true;
                yield* turnInput.onPromptOffer;
                continue;
              }
              restartObjective = activeGoal?.objective;
              input =
                activeGoal === undefined
                  ? codexInput
                  : yield* toCodexInput(
                      withRestartGoalContext(turnInput.message, activeGoal),
                      turnInput.modelSelection.model,
                    );
            }
            pendingTurn.hasPrompt = input.length > 0;
            pendingTurn.startSent = true;
            const turnTrigger = pendingTurn.hasPrompt ? codexTurnTrigger(turnInput) : undefined;
            const started = yield* client
              .request("turn/start", {
                ...turnStartParams,
                input,
                ...(turnTrigger === undefined ? {} : { turnTrigger }),
                // Retries and continuations resend no prompt, so they carry no steers to confirm.
                ...(turnInput.message.carriedSteerMessageIds === undefined || input.length === 0
                  ? {}
                  : { clientUserMessageId: turnInput.message.messageId }),
              })
              .pipe(withAppServerDeadline("turn/start"), (request) =>
                continuation === undefined
                  ? request
                  : Effect.raceFirst(request, Deferred.await(continuation.unloaded)),
              );
            const previousTurn =
              previousTurns.get(started.turn.id) ??
              (yield* Ref.get(activeTurns)).get(started.turn.id);
            if (
              previousTurn !== undefined &&
              previousTurn.input.attemptId !== turnInput.attemptId
            ) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CODEX_PROVIDER,
                detail:
                  "Codex returned a turn belonging to an earlier run. Stop the existing turn before retrying this message.",
              });
            }
            // A turn/started notification may have registered and completed this turn already.
            if ((yield* Ref.get(pendingRootTurns)).get(threadId) !== pendingTurn) return;
            yield* registerRootTurn({
              ...pendingTurn,
              nativeTurnId: started.turn.id,
              startedAt: codexTimestamp(started.turn.startedAt),
              waitForNativeStart: started.turn.startedAt === null,
            });
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.onExit((exit) =>
                Effect.flatMap(getNativeThreadId(turnInput.providerThread), (threadId) =>
                  Ref.update(pendingRootTurns, (current) => {
                    const pending = current.get(threadId);
                    if (pending?.turnInput !== turnInput) return current;
                    // Codex may have accepted an interrupted turn/start; its late turn/started
                    // must still register as this root turn so Stop can reach it.
                    if (pending.startSent === true && Exit.hasInterrupts(exit)) return current;
                    const updated = new Map(current);
                    updated.delete(threadId);
                    return updated;
                  }),
                ).pipe(Effect.ignore),
              ),
            ),
        );

        /** Starts a turn and then activates its paused goal; Stop cancels activation. */
        const activateGoal = Effect.fnUntraced(function* (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
          threadId: string,
          codexInput: ReturnType<typeof toCodexInput>,
        ) {
          // Hold fast first turns until activation.
          const activation = {
            stopped: false,
            wakeObjective: goalsPausedForWake.delete(threadId)
              ? goalsByNativeThread.get(threadId)?.objective
              : undefined,
          };
          goalActivations.set(threadId, activation);
          yield* Effect.gen(function* () {
            const goalBeforeStart = goalsByNativeThread.get(threadId);
            yield* applyThreadName(threadId, turnInput.appThread.title);
            yield* startNativeTurn(turnInput, yield* codexInput);
            if (activation.stopped) return;
            // A blocked update can land while the first turn starts; do not force active.
            // A goal already blocked before `/goal resume` is the one the user asked to reactivate.
            const goalAfterStart = goalsByNativeThread.get(threadId);
            if (goalAfterStart !== goalBeforeStart && goalAfterStart?.status === "blocked") return;
            const { goal } = yield* client.request("thread/goal/set", {
              threadId,
              status: "active",
            });
            goalsByNativeThread.set(threadId, providerGoalFromCodex(goal));
            if (activation.stopped) {
              const paused = yield* client.request("thread/goal/set", {
                threadId,
                status: "paused",
              });
              goalsByNativeThread.set(threadId, providerGoalFromCodex(paused.goal));
            }
          }).pipe(
            Effect.onError(() =>
              Effect.gen(function* () {
                const goal = goalsByNativeThread.get(threadId);
                if (
                  !activation.stopped &&
                  goalActivations.get(threadId) === activation &&
                  goal?.status === "paused" &&
                  goal.objective === activation.wakeObjective
                ) {
                  goalsPausedForWake.add(threadId);
                  yield* emitGoalUpdate(threadId);
                }
              }),
            ),
            Effect.ensuring(
              turnTerminalizationPermit.withPermits(1)(
                Effect.gen(function* () {
                  if (goalActivations.get(threadId) === activation) {
                    goalActivations.delete(threadId);
                  }
                  if (goalsByNativeThread.get(threadId)?.status !== "active") {
                    yield* releaseGoalHold(threadId);
                  }
                }),
              ),
            ),
          );
        });

        // Codex reports a thread's goal after it answers the load, so the report can still be in
        // flight. Reading the goal also delivers a turn Codex started before it answers the read.
        // A failed read leaves the goal unknown, and it fails: an unknown goal is not an absent one.
        const readUnreportedGoal = (threadId: string) =>
          Effect.suspend(() =>
            goalsByNativeThread.has(threadId)
              ? Effect.void
              : client.request("thread/goal/get", { threadId }).pipe(
                  withAppServerDeadline("thread/goal/get"),
                  // A Codex without goals has none to read.
                  Effect.catchIf(isCodexGoalsUnsupportedError, () =>
                    Effect.succeed({ goal: null }),
                  ),
                  Effect.flatMap(({ goal }) => {
                    if (goalsByNativeThread.has(threadId)) return Effect.void;
                    recordNativeGoal(threadId, goal == null ? null : providerGoalFromCodex(goal));
                    return emitGoalUpdate(threadId);
                  }),
                  // A report that arrived during a failed read is the answer. A read with no answer
                  // retired the session, and that still fails.
                  Effect.catchIf(
                    () => !retired && goalsByNativeThread.has(threadId),
                    () => Effect.void,
                  ),
                ),
          );

        /**
         * Ends a restart load whose run did not take the goal over, so the goal pauses like it
         * does for a turn no run owns. The load stays in place until the pause is done, so a turn
         * Codex reports in between is stopped here and does not pause the goal out of sight.
         */
        const endRestartLoad = Effect.fnUntraced(function* (
          threadId: string,
          load: NonNullable<ReturnType<typeof restartLoads.get>>,
          // A run that ended no longer reads this thread's events, so the session stores the pause.
          runEnded: boolean,
        ) {
          const owned = () => restartLoads.get(threadId) === load;
          if (!owned()) return;
          if (!load.loaded) {
            // No answer yet: the goal is not T3's to pause, and Stop does not wait for Codex.
            if (runEnded) load.ended = true;
            else restartLoads.delete(threadId);
            return;
          }
          goalUpdatesHeld.add(threadId);
          yield* Effect.gen(function* () {
            yield* readUnreportedGoal(threadId);
            // The read took time: a retry of the run can own the load by now.
            if (!owned()) return;
            if (goalsByNativeThread.get(threadId)?.status === "active") {
              const { goal } = yield* client
                .request("thread/goal/set", { threadId, status: "paused" })
                .pipe(withAppServerDeadline("thread/goal/set"));
              recordNativeGoal(threadId, providerGoalFromCodex(goal));
            }
            if (owned()) restartLoads.delete(threadId);
          }).pipe(
            Effect.catch((cause) => {
              // The goal can still be active. The load of a run that ended stays in place as
              // ended, so no retry takes it, and the next end, turn or orphan turn pauses again.
              if (owned()) {
                if (runEnded) load.ended = true;
                if (load.ended !== true) restartLoads.delete(threadId);
              }
              return Effect.logWarning("orchestration-v2.codex-goal-pause-failed", { cause });
            }),
            Effect.ensuring(
              Effect.suspend(() => {
                goalUpdatesHeld.delete(threadId);
                return emitGoalUpdate(threadId, runEnded);
              }),
            ),
          );
        });

        /**
         * Whether a turn continues the goal for a run a restart cut off. Any other turn on a
         * restart load means that run never took the goal over. So does a turn on a load whose
         * run ended with the goal not paused.
         */
        const continuesRestartLoad = Effect.fnUntraced(function* (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
          threadId: string,
        ) {
          const load = restartLoads.get(threadId);
          if (
            (load?.ended === true && load.loaded) ||
            (turnInput.restartContinuationOfRunId === undefined && load?.runId !== turnInput.runId)
          ) {
            if (load !== undefined) {
              yield* endRestartLoad(threadId, load, false);
              // Only a failed pause of a stopped goal leaves the load in place. The goal can
              // still be active, so this turn does not start, and the next one pauses again.
              if (restartLoads.get(threadId) === load) {
                return yield* toProtocolError(
                  "Codex did not pause the stopped goal; the new turn was not started.",
                );
              }
            }
            return false;
          }
          // A turn Codex started on load must stop before this one.
          yield* readUnreportedGoal(threadId);
          return true;
        });

        /**
         * Setting or resuming a goal starts the first goal turn with this run's
         * turn configuration (approvals, sandbox, model, plan mode), since a
         * turn Codex starts on its own reuses the last turn's settings.
         */
        const runGoalCommand = Effect.fn("CodexAdapter.runGoalCommand")(
          function* (
            turnInput: ProviderAdapter.ProviderAdapterTurnInput,
            command: OrchestrationV2GoalCommand,
          ) {
            yield* rejectIfRetired;
            if (command.type === "set") yield* validateCodexGoalObjective(command.objective);
            const threadId = yield* getNativeThreadId(turnInput.providerThread);
            setRootProviderThread(threadId, turnInput.providerThread);
            const readGoal = client
              .request("thread/goal/get", { threadId })
              .pipe(
                Effect.map((response) =>
                  response.goal == null ? null : providerGoalFromCodex(response.goal),
                ),
              );
            const current = yield* readGoal;
            recordNativeGoal(threadId, current);
            if (command.type === "show") {
              return yield* completeGoalCommandTurn(
                turnInput,
                current === null ? "No goal is set." : describeCodexGoal(current),
              );
            }
            goalsPausedForWake.delete(threadId);
            restartLoads.delete(threadId);
            if (command.type === "clear") {
              const { cleared } = yield* client.request("thread/goal/clear", { threadId });
              goalsByNativeThread.set(threadId, null);
              return yield* completeGoalCommandTurn(turnInput, cleared ? null : "No goal is set.");
            }
            if (current === null && command.type !== "set") {
              return yield* completeGoalCommandTurn(turnInput, "No goal is set.");
            }
            if (command.type === "pause") {
              const { goal } = yield* client.request("thread/goal/set", {
                threadId,
                status: "paused",
              });
              goalsByNativeThread.set(threadId, providerGoalFromCodex(goal));
              return yield* completeGoalCommandTurn(turnInput, null);
            }
            if (command.type === "set") {
              goalUpdatesHeld.add(threadId);
              if (current !== null) yield* client.request("thread/goal/clear", { threadId });
              // Keep paused until our turn starts so Codex cannot start one first.
              const { goal } = yield* client.request("thread/goal/set", {
                threadId,
                objective: command.objective,
                status: "paused",
              });
              goalsByNativeThread.set(threadId, providerGoalFromCodex(goal));
            }
            // A bare objective gets echoed back, and "start this goal" gets a
            // create_goal call that Codex rejects because the goal already exists.
            yield* activateGoal(
              turnInput,
              threadId,
              command.type === "set"
                ? toCodexInput(
                    {
                      ...turnInput.message,
                      text: `This thread's goal is already set. Do not call create_goal. Start working on it now: ${command.objective}`,
                    },
                    turnInput.modelSelection.model,
                  )
                : Effect.succeed([]),
            );
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.ensuring(
                Effect.suspend(() => {
                  const threadId = turnInput.providerThread.nativeThreadRef?.nativeId;
                  return threadId == null || !goalUpdatesHeld.has(threadId)
                    ? Effect.void
                    : releaseGoalUpdates(threadId);
                }),
              ),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: CODEX_PROVIDER,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    cause,
                  }),
              ),
            ),
        );

        const mcpAppsError = (detail: string) => (cause: unknown) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CODEX_PROVIDER,
            detail,
            payload: cause,
          });
        // Codex unloads idle threads; MCP requests against one fail until it is resumed.
        // The session's model and cwd belong to whichever thread opened this shared
        // app-server, so leave them out: Codex resumes with the thread's saved settings
        // and loads that workspace's project MCP servers.
        const withLoadedThread = <A, E, R>(
          providerThread: OrchestrationV2ProviderThread,
          threadId: string,
          request: Effect.Effect<A, E, R>,
        ) =>
          request.pipe(
            Effect.catchIf(isCodexThreadNotFoundError, () =>
              Effect.all([
                // Codex resumes in the thread's saved cwd, whose project config can add servers.
                readCodexThreadHistoryMetadata(client.raw, threadId).pipe(
                  Effect.map(({ cwd }) => cwd),
                  Effect.orElseSucceed(() => undefined),
                  withAppServerDeadline("thread/read"),
                  Effect.flatMap((cwd) =>
                    readMcpServerNames(cwd).pipe(
                      Effect.flatMap((names) =>
                        Effect.all([
                          readThreadMcpSession(providerThread.appThreadId, cwd, names),
                          Effect.succeed(names),
                        ]),
                      ),
                    ),
                  ),
                ),
                backgroundCompactionEnabled,
              ]).pipe(
                Effect.flatMap(([[mcpSession, mcpServerNames], backgroundCompaction]) =>
                  resumeNativeThread(threadId, mcpServerNames, mcpSession, {
                    excludeTurns: true,
                    ...codexThreadRuntimeParams({
                      backgroundCompaction,
                      lateBackgroundCompaction: supportsCompactionThreshold,
                      mcpToolRefresh: supportsMcpToolRefresh,
                      threadId: providerThread.appThreadId,
                      mcpSession,
                      mcpServerNames,
                    }),
                  }),
                ),
                Effect.andThen(request),
              ),
            ),
          );
        const mcpApps: ProviderAdapter.ProviderAdapterMcpApps = {
          listTools: Effect.fn("CodexAdapter.listTools")(
            function* (toolsInput) {
              const threadId = yield* getNativeThreadId(toolsInput.providerThread);
              const response = yield* withLoadedThread(
                toolsInput.providerThread,
                threadId,
                ensureInitialized.pipe(
                  Effect.andThen(
                    client.request("mcpServerStatus/list", {
                      threadId,
                      serverName: toolsInput.server,
                      detail: "toolsAndAuthOnly",
                    }),
                  ),
                ),
              );
              const server = response.data.find((entry) => entry.name === toolsInput.server);
              return Object.values(server?.tools ?? {});
            },
            Effect.mapError(mcpAppsError("Failed to list Codex MCP tools.")),
          ),
          callTool: Effect.fn("CodexAdapter.callTool")(
            function* (callInput) {
              const threadId = yield* getNativeThreadId(callInput.providerThread);
              const response = yield* withLoadedThread(
                callInput.providerThread,
                threadId,
                ensureInitialized.pipe(
                  Effect.andThen(
                    client.request("mcpServer/tool/call", {
                      threadId,
                      server: callInput.server,
                      tool: callInput.tool,
                      arguments: callInput.arguments as Schema.Json,
                    }),
                  ),
                ),
              );
              return {
                content: response.content,
                ...(response.structuredContent === undefined
                  ? {}
                  : { structuredContent: response.structuredContent }),
                ...(response.isError === true ? { isError: true } : {}),
                ...(response._meta === undefined ? {} : { _meta: response._meta }),
              };
            },
            Effect.mapError(mcpAppsError("Codex MCP tool call failed.")),
          ),
          readResource: Effect.fn("CodexAdapter.readResource")(
            function* (readInput) {
              const threadId = yield* getNativeThreadId(readInput.providerThread);
              const response = yield* withLoadedThread(
                readInput.providerThread,
                threadId,
                ensureInitialized.pipe(
                  Effect.andThen(
                    client.request("mcpServer/resource/read", {
                      threadId,
                      server: readInput.server,
                      uri: readInput.uri,
                    }),
                  ),
                ),
              );
              return { contents: response.contents };
            },
            Effect.mapError(mcpAppsError("Codex MCP resource read failed.")),
          ),
        };

        // turn/steer carries no settings, and the turns Codex starts on its own reuse the thread's.
        const applyServiceTier = Effect.fn("CodexAdapter.applyServiceTier")(function* (
          threadId: string,
          modelSelection: ModelSelection | undefined,
        ) {
          const serviceTier =
            adapterOptions.resolveRuntime === undefined
              ? getCodexServiceTierOptionValue(modelSelection)
              : undefined;
          if (serviceTier === undefined) return;
          const applied = yield* client
            .request("thread/settings/update", { threadId, serviceTier })
            .pipe(
              Effect.as(true),
              Effect.catch((cause) =>
                Effect.logWarning("orchestration-v2.codex-service-tier-update-failed", {
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );
          if (!applied) return;
          for (const turn of (yield* Ref.get(activeTurns)).values()) {
            if (turn.providerThread.nativeThreadRef?.nativeId === threadId) {
              turn.appliedServiceTier = serviceTier;
            }
          }
        });

        const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
          listenerLoadId: (thread) => {
            const id = thread.nativeThreadRef?.nativeId;
            return id == null ? undefined : loadedConfig.get(id)?.loadId;
          },
          instanceId: adapterOptions.instanceId,
          driver: CODEX_PROVIDER,
          providerSessionId: input.providerSessionId,
          // Turn start republishes this record, so it carries the step MCP startup is still on.
          get providerSession() {
            return withStartupPhase(session);
          },
          events: Stream.fromEffectRepeat(Queue.take(events)),
          isUsageLoginCurrent,
          onTurnItemDelivered: (item) => {
            undeliveredResults.delete(item);
          },
          canReuseContextUsage: canReuseCodexContextUsage,
          normalizeThreadLoadModelSelection: normalizeCodexThreadLoadModelSelection,
          // Exec sessions, background terminals and subagents all live in the app-server process.
          backgroundTasksEndWithProcess: true,
          // Idle release can beat delayed subagent resumes: Codex reports them completed between turns with no resume-expected signal.
          hasPendingBackgroundWork: Effect.gen(function* () {
            for (const items of (yield* Ref.get(runningCommandItemsByTurn)).values()) {
              if (items.size > 0) {
                return true;
              }
            }
            for (const items of (yield* Ref.get(runningDynamicToolsByTurn)).values()) {
              if (items.size > 0) {
                return true;
              }
            }
            if ((yield* Ref.get(pendingMcpCaptures)).size > 0) {
              return true;
            }
            for (const state of imageTurns.values()) {
              if (state.running.size > 0 || state.saved.size > 0) return true;
            }
            const registeredSubagents = yield* Ref.get(subagentThreads);
            for (const subagent of registeredSubagents.values()) {
              if (subagent.task.status === "running") {
                return true;
              }
            }
            if (undeliveredResults.size > 0) return true;
            // Start-Process can finish while its worker still belongs to the app-server's kill job.
            if (client.windowsShellThreads !== undefined) {
              const threads = yield* client.windowsShellThreads;
              return threads.some(
                (id) => appThreadByNativeThread.has(id) || registeredSubagents.has(id),
              );
            }
            return false;
          }),
          // Untraced: the run's event stream calls this once per provider event.
          hasPendingBackgroundWorkForThread: Effect.fnUntraced(function* (providerThread) {
            const contexts = [
              ...(yield* Ref.get(activeTurns)).values(),
              ...(yield* Ref.get(settledTurns)).values(),
            ];
            for (const context of contexts) {
              // A parent turn that ended is in neither list while its subagent still runs.
              if (
                context.providerThread.id !== providerThread.id &&
                !isSubagentOfProviderThread(context, providerThread.id)
              )
                continue;
              if (yield* turnHasRetainedBackgroundWork(context.nativeTurnId)) return true;
              if (
                context.subagent !== null &&
                (yield* Ref.get(activeTurns)).has(context.nativeTurnId)
              )
                return true;
            }
            return false;
          }),
          awaitBackgroundTasks: Effect.fn("CodexAdapter.awaitBackgroundTasks")(function* ({
            providerThread,
            taskIds,
            awaited,
            needsUserAction,
          }) {
            // Only a root command wakes the agent when it ends.
            const rootCommandTurnIds = Effect.gen(function* () {
              const contexts = new Map([
                ...(yield* Ref.get(settledTurns)),
                ...(yield* Ref.get(activeTurns)),
              ]);
              return new Set(
                [...(yield* Ref.get(runningCommandItemsByTurn)).keys()].filter((nativeTurnId) => {
                  const context = contexts.get(nativeTurnId);
                  return (
                    context?.providerThread.id === providerThread.id && context.subagent === null
                  );
                }),
              );
            });
            // Codex shows the agent a terminal's session id, its processId. A command that waited
            // on approval starts without one, so Codex's terminal list maps unseen ids to items.
            const turnIds = yield* rootCommandTurnIds;
            const running = yield* Ref.get(runningCommandItemsByTurn);
            const commands = [...turnIds].flatMap((id) => [...(running.get(id)?.values() ?? [])]);
            const unseen = taskIds.filter(
              (taskId) =>
                !commands.some((tracked) => taskId === tracked.id || taskId === tracked.processId),
            );
            const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
            const learnedProcessIds = new Map<string, string>();
            if (
              unseen.length > 0 &&
              nativeThreadId != null &&
              commands.some((tracked) => tracked.processId === undefined)
            ) {
              const terminals = yield* listBackgroundTerminals(nativeThreadId).pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterProtocolError({
                      driver: CODEX_PROVIDER,
                      detail: "Could not list Codex background terminals.",
                      cause,
                    }),
                ),
              );
              for (const terminal of terminals) {
                if (terminal.itemId !== undefined && unseen.includes(terminal.processId)) {
                  learnedProcessIds.set(terminal.itemId, terminal.processId);
                }
              }
            }
            // Item events hold this permit, so a mark never lists a command after its result.
            return yield* turnTerminalizationPermit.withPermits(1)(
              Effect.gen(function* () {
                const eligible = yield* rootCommandTurnIds;
                const matched = new Set<string>();
                yield* Ref.update(runningCommandItemsByTurn, (current) => {
                  const updated = new Map(current);
                  for (const nativeTurnId of eligible) {
                    for (const tracked of current.get(nativeTurnId)?.values() ?? []) {
                      const processId = tracked.processId ?? learnedProcessIds.get(tracked.id);
                      const named = taskIds.filter(
                        (taskId) => taskId === tracked.id || taskId === processId,
                      );
                      if (named.length === 0) continue;
                      for (const taskId of named) matched.add(taskId);
                      const {
                        awaited: _awaited,
                        needsUserAction: _needsUserAction,
                        ...rest
                      } = tracked;
                      updated.set(
                        nativeTurnId,
                        new Map(updated.get(nativeTurnId)).set(tracked.id, {
                          ...rest,
                          ...(processId === undefined ? {} : { processId }),
                          ...(awaited ? { awaited: true as const } : {}),
                          ...(awaited && needsUserAction === true
                            ? { needsUserAction: true as const }
                            : {}),
                        }),
                      );
                    }
                  }
                  return updated;
                });
                yield* publishAwaitedCommandRosters();
                return { matched: [...matched] };
              }),
            );
          }),
          ensureThread: (threadInput) =>
            rejectIfRetired.pipe(
              Effect.andThen(ensureInitialized),
              Effect.andThen(
                Effect.all([
                  readMcpServerNames(threadInput.runtimePolicy.cwd).pipe(
                    Effect.flatMap((names) =>
                      Effect.all([
                        readThreadMcpSession(
                          threadInput.threadId,
                          threadInput.runtimePolicy.cwd,
                          names,
                        ),
                        Effect.succeed(names),
                      ]),
                    ),
                  ),
                  adapterOptions.models ?? Effect.succeed([]),
                  backgroundCompactionEnabled,
                ]),
              ),
              Effect.flatMap(([[mcpSession, mcpServerNames], models, backgroundCompaction]) => {
                const loadId = String(++loadSequence);
                return client
                  .request("thread/start", {
                    ...withListenerOwner(
                      codexThreadRuntimeParams({
                        backgroundCompaction,
                        lateBackgroundCompaction: supportsCompactionThreshold,
                        mcpToolRefresh: supportsMcpToolRefresh,
                        threadId: threadInput.threadId,
                        mcpSession,
                        mcpServerNames,
                        modelSelection: threadInput.modelSelection,
                        runtimePolicy: threadInput.runtimePolicy,
                        reasoningEffort: codexReasoningEffort(models, threadInput.modelSelection),
                      }),
                      loadId,
                    ),
                    threadSource: IdAllocator.isDelegatedTaskThread(threadInput.threadId)
                      ? "subagent"
                      : "user",
                  })
                  .pipe(
                    Effect.tap((response) =>
                      Effect.sync(() => {
                        recordLoad(
                          response.thread.id,
                          mcpServerNames,
                          backgroundCompaction,
                          mcpSession,
                          loadId,
                        );
                      }),
                    ),
                  );
              }),
              Effect.tap((response) => {
                appThreadByNativeThread.set(response.thread.id, threadInput.threadId);
                return reportStartupPhase().pipe(
                  Effect.andThen(reportMcpStartup(response.thread.id)),
                );
              }),
              Effect.map((response): OrchestrationV2ProviderThread =>
                providerThreadFromCodexThread({
                  appThreadId: threadInput.threadId,
                  idAllocator,
                  ownerNodeId: null,
                  providerSessionId: input.providerSessionId,
                  providerInstanceId: adapterOptions.instanceId,
                  thread: response.thread,
                }),
              ),
              withAppServerDeadline("thread/start"),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterEnsureThreadError({
                    driver: CODEX_PROVIDER,
                    threadId: threadInput.threadId,
                    cause,
                  }),
              ),
            ),
          resumeThread: Effect.fn("CodexAdapter.resumeThread")(
            function* (threadInput) {
              yield* rejectIfRetired;
              const nativeThreadId = yield* getNativeThreadId(threadInput.providerThread);
              const appThreadId = threadInput.threadId ?? threadInput.providerThread.appThreadId;
              if (appThreadId != null) appThreadByNativeThread.set(nativeThreadId, appThreadId);
              const mcpServerNames = yield* readMcpServerNames(threadInput.runtimePolicy?.cwd);
              const asyncCompaction = yield* backgroundCompactionEnabled;
              const mcpSession = yield* readThreadMcpSession(
                appThreadId,
                threadInput.runtimePolicy?.cwd,
                mcpServerNames,
              );
              const resume = resumeNativeThread(nativeThreadId, mcpServerNames, mcpSession, {
                excludeTurns: true,
                ...codexThreadRuntimeParams({
                  backgroundCompaction: asyncCompaction,
                  lateBackgroundCompaction: supportsCompactionThreshold,
                  mcpToolRefresh: supportsMcpToolRefresh,
                  threadId: appThreadId,
                  mcpSession,
                  mcpServerNames,
                  ...(threadInput.modelSelection === undefined
                    ? {}
                    : {
                        modelSelection: threadInput.modelSelection,
                        // A loaded thread runs at its load effort; a higher turn/start effort is ignored.
                        reasoningEffort: codexReasoningEffort(
                          adapterOptions.models === undefined ? [] : yield* adapterOptions.models,
                          threadInput.modelSelection,
                        ),
                      }),
                  ...(threadInput.runtimePolicy === undefined
                    ? {}
                    : { runtimePolicy: threadInput.runtimePolicy }),
                }),
                ...(threadInput.restartContinuationRunId === undefined ||
                threadInput.runtimePolicy === undefined
                  ? {}
                  : yield* codexLoadPermissions(
                      threadInput.runtimePolicy,
                      McpProviderSession.isCaptainSession(mcpSession),
                    )),
              });
              // Codex resumes an active goal's turns right after the response; own them before it.
              const previousRoot = rootProviderThreads.get(nativeThreadId);
              setRootProviderThread(nativeThreadId, threadInput.providerThread);
              // A Stop whose pause Codex rejected keeps its ended load through a reload of the same
              // thread. The goal can still be active, so no new load replaces it, and it counts
              // as not loaded until Codex accepts this load or starts a turn on it.
              const stoppedLoad = restartLoads.get(nativeThreadId);
              const restartLoad =
                stoppedLoad?.ended === true
                  ? stoppedLoad
                  : threadInput.restartContinuationRunId === undefined
                    ? undefined
                    : { runId: threadInput.restartContinuationRunId, loaded: false };
              if (restartLoad === undefined) restartLoads.delete(nativeThreadId);
              else {
                restartLoad.loaded = false;
                restartLoads.set(nativeThreadId, restartLoad);
              }
              goalUpdatesHeld.add(nativeThreadId);
              const response = yield* ensureInitialized.pipe(
                Effect.andThen(appThreadId == null ? resume : reportingResume(appThreadId, resume)),
                withAppServerDeadline("thread/resume"),
                Effect.flatMap(decodeCodexResumeMetadata),
                // Stay registered: a lost or undecodable response may still have resumed the thread.
                Effect.onError(() =>
                  Effect.suspend(() => {
                    if (previousRoot !== undefined) {
                      setRootProviderThread(nativeThreadId, previousRoot);
                    }
                    return releaseGoalUpdates(nativeThreadId);
                  }),
                ),
              );
              if (restartLoad !== undefined) restartLoad.loaded = true;
              const resumed = {
                ...threadInput.providerThread,
                providerSessionId: input.providerSessionId,
                providerInstanceId: adapterOptions.instanceId,
                status: "idle",
                nativeThreadRef: {
                  driver: CODEX_PROVIDER,
                  nativeId: response.thread.id,
                  strength: "strong",
                },
                nativeConversationHeadRef: threadInput.providerThread.nativeConversationHeadRef,
                updatedAt: codexTimestamp(response.thread.updatedAt),
              } satisfies OrchestrationV2ProviderThread;
              setRootProviderThread(nativeThreadId, resumed);
              yield* releaseGoalUpdates(nativeThreadId);
              return rootProviderThreads.get(nativeThreadId) ?? resumed;
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  isCodexActiveWriterError(cause)
                    ? new ProviderAdapter.ProviderAdapterThreadInUseError({
                        driver: CODEX_PROVIDER,
                        providerThreadId: threadInput.providerThread.id,
                        detail: CODEX_THREAD_IN_USE_MESSAGE,
                        cause,
                      })
                    : new ProviderAdapter.ProviderAdapterResumeThreadError({
                        driver: CODEX_PROVIDER,
                        providerSessionId: input.providerSessionId,
                        providerThreadId: threadInput.providerThread.id,
                        cause,
                      }),
                ),
              ),
          ),
          compactThread: Effect.fn("CodexAdapter.compactThread")(
            function* (turnInput) {
              const threadId = yield* getNativeThreadId(turnInput.providerThread);
              const { modelSelection } = turnInput;
              const models =
                adapterOptions.models === undefined ? [] : yield* adapterOptions.models;
              const effort = codexReasoningEffort(models, modelSelection);
              // ChatGPT subscription sharing rejects service tiers. Codex keeps the thread's last
              // speed when none is sent, and null would also drop the one in the user's config.
              const serviceTier =
                adapterOptions.resolveRuntime === undefined
                  ? (getCodexServiceTierOptionValue(modelSelection) ??
                    codexOptionDefault(models, modelSelection.model, "serviceTier"))
                  : undefined;
              // thread/compact/start takes no model: Codex would compact with the last turn's, which
              // may be one the user switched away from. A Codex without this request still does.
              yield* client
                .request("thread/settings/update", {
                  threadId,
                  model: modelSelection.model,
                  ...(effort === undefined ? {} : { effort }),
                  ...(serviceTier === undefined ? {} : { serviceTier }),
                })
                .pipe(
                  Effect.catchIf(isCodexUnknownMethodError, (cause) =>
                    Effect.logWarning("orchestration-v2.codex-compaction-model-update-failed", {
                      cause,
                    }),
                  ),
                  withAppServerDeadline("thread/settings/update"),
                );
              yield* Ref.update(pendingRootTurns, (current) =>
                new Map(current).set(threadId, { turnInput }),
              );
              const compact = client.request("thread/compact/start", { threadId });
              let request: Fiber.Fiber<unknown, unknown> | undefined;
              // Codex still runs a compaction stopped before its answer. Until that turn ends it is
              // an orphan, so the next message neither adopts it nor starts beside it.
              yield* awaitOrphanTurn(threadId).pipe(
                Effect.andThen(compact.pipe(Effect.forkIn(scope, { startImmediately: true }))),
                Effect.tap((fiber) => Effect.sync(() => (request = fiber))),
                Effect.flatMap(Fiber.join),
                Effect.onError((cause) =>
                  Effect.gen(function* () {
                    const pending = yield* Ref.get(pendingRootTurns);
                    if (pending.get(threadId)?.turnInput !== turnInput) return;
                    yield* Ref.update(pendingRootTurns, (current) => {
                      const next = new Map(current);
                      next.delete(threadId);
                      return next;
                    });
                    if (request === undefined || !Cause.hasInterruptsOnly(cause)) return;
                    orphanTurns.set(threadId, { ended: yield* Deferred.make<void>() });
                    yield* Fiber.await(request).pipe(
                      Effect.flatMap((exit) =>
                        Exit.isFailure(exit) ? endOrphanTurn(threadId) : Effect.void,
                      ),
                      Effect.forkIn(scope),
                    );
                  }).pipe(turnTerminalizationPermit.withPermits(1)),
                ),
              );
            },
            (effect, turnInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterTurnStartError({
                      driver: CODEX_PROVIDER,
                      threadId: turnInput.threadId,
                      providerThreadId: turnInput.providerThread.id,
                      runId: turnInput.runId,
                      cause,
                    }),
                ),
              ),
          ),
          injectHistory: Effect.fn("CodexAdapter.injectHistory")(
            function* (input) {
              const threadId = yield* getNativeThreadId(input.providerThread);
              return yield* client
                .request("thread/inject_items", {
                  threadId,
                  items: historyResponseItems(input.messages, input.context),
                })
                .pipe(
                  Effect.as(true),
                  // Retry only unknown-method errors, which precede history mutation. Transport or payload errors leave delivery ambiguous.
                  Effect.catchTags({
                    CodexAppServerRequestError: (error) =>
                      error.code === -32601 ? Effect.succeed(false) : Effect.fail(error),
                  }),
                );
            },
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CODEX_PROVIDER,
                  detail: "Failed to inject historical context",
                  cause,
                }),
            ),
          ),
          endRestartLoad: ({ providerThread, runId }) =>
            Effect.suspend(() => {
              const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
              const load = nativeThreadId == null ? undefined : restartLoads.get(nativeThreadId);
              return nativeThreadId == null || load?.runId !== runId
                ? Effect.void
                : endRestartLoad(nativeThreadId, load, true);
            }),
          retryRestartLoad: ({ providerThread, runId, retryRunId }) =>
            Effect.sync(() => {
              const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
              const load = nativeThreadId == null ? undefined : restartLoads.get(nativeThreadId);
              if (nativeThreadId != null && load?.runId === runId && load.ended !== true) {
                restartLoads.set(nativeThreadId, { ...load, runId: retryRunId });
              }
            }),
          resumeTurn: (input) => runtime.startTurn(ProviderAdapter.resumeTurnInput(input)),
          prefersMessageReferences: true,
          supportsRestartSteerReceipts: () => supportsRestartSteerReceipts,
          reportsSteerAcceptance: true,
          startTurn: (turnInput) => {
            const continuation =
              turnInput.restartContinuationOfRunId !== undefined || turnInput.resume === true;
            const goalCommand = !continuation ? parseCodexGoalCommand(turnInput.message) : null;
            if (goalCommand !== null) return runGoalCommand(turnInput, goalCommand);
            const nativeThreadId = turnInput.providerThread.nativeThreadRef?.nativeId;
            return Effect.gen(function* () {
              yield* rejectIfRetired;
              const continuesRestartGoal =
                nativeThreadId != null && (yield* continuesRestartLoad(turnInput, nativeThreadId));
              const projectedGoal = turnInput.providerThread.goal;
              if (
                !continuation &&
                nativeThreadId != null &&
                projectedGoal?.status === "paused" &&
                projectedGoal.resumeOnWake === true &&
                !goalsByNativeThread.has(nativeThreadId)
              ) {
                const { goal } = yield* client
                  .request("thread/goal/get", { threadId: nativeThreadId })
                  .pipe(withAppServerDeadline("thread/goal/get"));
                recordNativeGoal(
                  nativeThreadId,
                  goal == null ? null : providerGoalFromCodex(goal),
                  projectedGoal,
                );
              }
              if (
                !continuation &&
                nativeThreadId != null &&
                goalsPausedForWake.has(nativeThreadId) &&
                goalsByNativeThread.get(nativeThreadId)?.status === "paused"
              ) {
                return yield* activateGoal(
                  turnInput,
                  nativeThreadId,
                  toCodexInput(turnInput.message, turnInput.modelSelection.model),
                );
              }
              // Not in startNativeTurn: a retry would replay its captured, possibly stale title.
              if (nativeThreadId != null) {
                yield* applyThreadName(nativeThreadId, turnInput.appThread.title);
              }
              yield* startNativeTurn(
                turnInput,
                turnInput.resume !== true
                  ? yield* toCodexInput(turnInput.message, turnInput.modelSelection.model)
                  : [],
                continuesRestartGoal,
              );
            }).pipe(
              // Kept until the turn starts: Codex can report the turn it started on load until then.
              Effect.tap(() =>
                Effect.sync(() => {
                  if (nativeThreadId != null) restartLoads.delete(nativeThreadId);
                }),
              ),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: CODEX_PROVIDER,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    cause,
                  }),
              ),
            );
          },
          steerTurn: Effect.fn("CodexAdapter.steerTurn")(
            function* (turnInput) {
              const threadId = yield* getNativeThreadId(turnInput.providerThread);
              const latestTurnId = latestRunTurnId(turnInput.providerTurnId);
              const held = heldGoalTurn(turnInput.providerThread, latestTurnId);
              const providerTurnId =
                held === undefined
                  ? latestTurnId
                  : ((yield* Deferred.await(held.hold.next))?.providerTurnId ?? latestTurnId);
              let activeTurn = Array.from((yield* Ref.get(activeTurns)).values()).find(
                (candidate) => candidate.providerTurnId === providerTurnId,
              );
              const startingRetry = turnContinuations.get(threadId)?.context;
              if (activeTurn === undefined && startingRetry?.providerTurnId === providerTurnId) {
                activeTurn = startingRetry;
              }
              while (activeTurn?.turnRetryPending !== undefined) {
                activeTurn = yield* Deferred.await(activeTurn.turnRetryPending);
              }
              if (activeTurn === undefined) {
                return yield* toProtocolError(
                  `Provider turn ${turnInput.providerTurnId} is not active and cannot be steered.`,
                );
              }

              // Codex loads skills only from turn/start; turn/steer ignores even a typed skill item.
              // Declining runs the message as the next turn.
              if (
                turnInput.message.text.search(SKILL_MENTION_PATTERN) !== -1 &&
                steerInvokesCodexSkill(
                  turnInput.message.text,
                  yield* readSkillNames(activeTurn.input.runtimePolicy.cwd, turnInput.message.text),
                )
              ) {
                return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                  driver: CODEX_PROVIDER,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId: turnInput.providerTurnId,
                });
              }

              yield* applyServiceTier(threadId, turnInput.modelSelection);
              const codexInput = yield* toCodexInput(
                turnInput.message,
                reroutedTurnModels.get(activeTurn.nativeTurnId) ??
                  activeTurn.input.modelSelection.model,
              );
              // turn/steer takes no additionalContext, so notes the thread has not been sent go
              // as quoted user input, the way restoreAdditionalContext resends them.
              const sentContext = (yield* Ref.get(additionalContextByThread)).get(threadId);
              const unsentNotes = (turnInput.appContext ?? []).filter(
                (entry) => sentContext?.[entry.key]?.value !== entry.text,
              );
              // Register before sending: Codex can record the steer before it answers the request.
              const clientUserMessageId = turnInput.message.messageId;
              const pendingSteers = (activeTurn.pendingSteers ??= new Map());
              const pendingSteer = {
                type: "steer.updated",
                driver: CODEX_PROVIDER,
                threadId: turnInput.threadId,
                runId: turnInput.runId,
                messageId: turnInput.message.messageId,
                status: "pending",
              } satisfies CodexSteerUpdate;
              pendingSteers.set(clientUserMessageId, {
                update: pendingSteer,
                message: turnInput.message,
              });
              yield* emitProviderEvent(pendingSteer);
              yield* client
                .request("turn/steer", {
                  clientUserMessageId,
                  expectedTurnId: activeTurn.nativeTurnId,
                  input: [
                    ...unsentNotes.map((entry) => ({
                      type: "text" as const,
                      text: `<external_${entry.key}>${entry.text}</external_${entry.key}>`,
                    })),
                    ...codexInput,
                  ],
                  threadId,
                })
                .pipe(
                  // Codex recorded the steer before the request failed, so it was delivered.
                  Effect.catch((error) =>
                    pendingSteers.has(clientUserMessageId) ? Effect.fail(error) : Effect.void,
                  ),
                  // A steer Codex did not take is not waiting to be read; the caller handles the
                  // failure. One the orchestrator requeues is reported unread instead.
                  Effect.onError(() =>
                    pendingSteers.delete(clientUserMessageId)
                      ? emitProviderEvent({
                          ...pendingSteer,
                          status: turnInput.requeuedIfUnread === true ? "cancelled" : "completed",
                        })
                      : Effect.void,
                  ),
                );
              if (unsentNotes.length > 0) {
                yield* Ref.update(additionalContextByThread, (current) => {
                  const next = new Map(current);
                  next.set(threadId, {
                    ...current.get(threadId),
                    ...Object.fromEntries(
                      unsentNotes.map((entry) => [
                        entry.key,
                        { kind: "untrusted" as const, value: entry.text },
                      ]),
                    ),
                  });
                  return next;
                });
              }
            },
            (effect, turnInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  cause._tag === "ProviderAdapterSteerDeclinedError"
                    ? cause
                    : new ProviderAdapter.ProviderAdapterSteerRunError({
                        driver: CODEX_PROVIDER,
                        providerThreadId: turnInput.providerThread.id,
                        providerTurnId: turnInput.providerTurnId,
                        cause,
                      }),
                ),
              ),
          ),
          applyThreadTitle: Effect.fn("CodexAdapter.applyThreadTitle")(function* ({
            providerThread,
            title,
          }) {
            const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
            if (nativeThreadId != null) yield* applyThreadName(nativeThreadId, title);
          }),
          applyModelSelection: Effect.fn("CodexAdapter.applyModelSelection")(function* ({
            providerThread,
            modelSelection,
          }) {
            const threadId = providerThread.nativeThreadRef?.nativeId;
            if (threadId != null) yield* applyServiceTier(threadId, modelSelection);
          }),
          isThreadArchived: (providerThread) =>
            archivedThreads.has(providerThread.nativeThreadRef?.nativeId ?? ""),
          releaseOnNetworkChange: Effect.succeed(true),
          programReplaced: Effect.suspend(() => programReplaced),
          // Dropping this connection's subscription lets the shared app-server
          // shut the native thread (and its MCP servers) down once it is idle.
          unloadThread: Effect.fn("CodexAdapter.unloadThread")(
            function* (unloadInput) {
              const nativeThreadId = yield* getNativeThreadId(unloadInput.providerThread);
              sessionApprovals.delete(nativeThreadId);
              // Another writer can take an unloaded thread, so its goal is no longer T3's to pause.
              restartLoads.delete(nativeThreadId);
              // Archive also unloads, inline and without thread/closed; resumeNativeThread
              // unarchives it on the next turn.
              if (unloadInput.archive === true) {
                if (
                  !archivedThreads.has(nativeThreadId) &&
                  !loadedConfig.has(nativeThreadId) &&
                  (yield* wasArchivedByCodex(client.raw, nativeThreadId))
                ) {
                  archivedThreads.add(nativeThreadId);
                }
                if (!archivedThreads.has(nativeThreadId)) {
                  yield* client.request("thread/archive", { threadId: nativeThreadId }).pipe(
                    Effect.tapError((cause) =>
                      Effect.sync(() => {
                        if (
                          cause._tag === "CodexAppServerRequestError" &&
                          /\bno rollout found\b/i.test(cause.errorMessage)
                        ) {
                          archivedThreads.add(nativeThreadId);
                        }
                      }),
                    ),
                  );
                  archivedThreads.add(nativeThreadId);
                }
                loadedConfig.delete(nativeThreadId);
                endMcpStartupLoad(nativeThreadId);
              } else {
                const closing = yield* unsubscribeNativeThread(nativeThreadId);
                if (unloadInput.awaitClosed === true) yield* Deferred.await(closing);
              }
              // No turn/completed arrives for an unloaded thread, so a Stop Codex never
              // confirmed would otherwise keep its turn open for the life of the session.
              yield* endOrphanTurn(nativeThreadId);
              // Force stop can unload one thread while the shared session stays alive.
              // A stopped start can no longer register on this attachment.
              const retry = turnContinuations.get(nativeThreadId);
              if (
                retry?.context.turnRetryPending !== undefined &&
                Deferred.isDoneUnsafe(retry.stop)
              ) {
                yield* Deferred.fail(retry.unloaded, retryStopped);
                yield* Deferred.await(retry.context.turnRetryPending);
              }
              const interrupting = yield* Ref.get(interruptingNativeTurns);
              const completedAt = yield* DateTime.now;
              for (const context of (yield* Ref.get(activeTurns)).values()) {
                if (
                  context.providerThread.id !== unloadInput.providerThread.id ||
                  !interrupting.has(context.nativeTurnId)
                )
                  continue;
                yield* finalizeCodexTurn({
                  context,
                  nativeTurnId: context.nativeTurnId,
                  status: "interrupted",
                  completedAt,
                });
              }
            },
            (effect, unloadInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  cause._tag === "ProviderAdapterProtocolError"
                    ? cause
                    : new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: CODEX_PROVIDER,
                        detail: `Failed to unload Codex thread for provider thread ${unloadInput.providerThread.id}`,
                        cause,
                      }),
                ),
              ),
          ),
          interruptTurn: Effect.fn("CodexAdapter.interruptTurn")(
            function* (requestedInput) {
              const nativeThreadId = requestedInput.providerThread.nativeThreadRef?.nativeId;
              const continuation =
                nativeThreadId == null ? undefined : turnContinuations.get(nativeThreadId);
              const startingRetry =
                continuation?.context.providerTurnId ===
                latestRunTurnId(requestedInput.providerTurnId)
                  ? continuation
                  : undefined;
              const pendingRetry = startingRetry?.context.turnRetryPending;
              if (startingRetry !== undefined) {
                yield* Deferred.fail(startingRetry.stop, retryStopped);
              }
              const { turnInput, goalTurns } = yield* resolveGoalStopTarget(requestedInput);
              const [activeTurnContexts, settledTurnContexts] =
                yield* turnTerminalizationPermit.withPermits(1)(
                  Effect.gen(function* () {
                    return [
                      Array.from((yield* Ref.get(activeTurns)).values()),
                      Array.from((yield* Ref.get(settledTurns)).values()),
                    ] as const;
                  }),
                );
              const activeTurn =
                activeTurnContexts.find(
                  (candidate) => candidate.providerTurnId === turnInput.providerTurnId,
                ) ??
                (turnInput.requestRuntimeRestart === true
                  ? settledTurnContexts.find(
                      (candidate) => candidate.providerThread.id === turnInput.providerThread.id,
                    )
                  : undefined);
              // Finished root turns that still have subagents running, or commands those left behind.
              const outlivedRoots = new Set(
                requestedInput.requestRuntimeRestart === true
                  ? [...activeTurnContexts, ...settledTurnContexts]
                      .filter((context) =>
                        isSubagentOfProviderThread(context, requestedInput.providerThread.id),
                      )
                      .map((context) => rootCodexTurn(context).owner)
                      .filter((owner) => !activeTurnContexts.includes(owner))
                  : [],
              );
              const outlivedItsRoot = (context: ActiveCodexTurnContext) =>
                isSubagentOfProviderThread(context, requestedInput.providerThread.id) &&
                outlivedRoots.has(rootCodexTurn(context).owner);
              // These have no active root turn to confirm Stop for them.
              const outlivingSubagents = activeTurnContexts.filter(outlivedItsRoot);
              const lineageRoots = Array.from(
                new Set([
                  ...(activeTurn === undefined ? [] : [activeTurn]),
                  ...(startingRetry === undefined ? [] : [startingRetry.context]),
                  ...goalTurns,
                  ...outlivingSubagents,
                ]),
              );
              const inLineage = (context: ActiveCodexTurnContext) =>
                lineageRoots.some(
                  (root) => context === root || isDescendantCodexTurn(context, root),
                ) ||
                // Not the whole thread: late cleanup must spare subagents of turns started after Stop.
                outlivedItsRoot(context);
              const interruptTargetContexts = [
                ...(activeTurn === undefined ? [] : [activeTurn]),
                ...activeTurnContexts.filter(
                  (candidate) => candidate !== activeTurn && inLineage(candidate),
                ),
                ...settledTurnContexts.filter(
                  (candidate) =>
                    candidate !== activeTurn &&
                    ((turnInput.requestRuntimeRestart === true &&
                      candidate.providerThread.id === turnInput.providerThread.id) ||
                      inLineage(candidate)),
                ),
              ];
              if (interruptTargetContexts.length === 0 && pendingRetry === undefined) {
                if (turnInput.requestRuntimeRestart === true) return;
                return yield* toProtocolError(
                  `Provider turn ${turnInput.providerTurnId} is not active and cannot be interrupted.`,
                );
              }
              const interruptTargets: Array<{
                readonly context: ActiveCodexTurnContext;
                readonly completion: Deferred.Deferred<void, never>;
              }> = [];
              const trackedInterruptNativeTurnIds = new Set<string>();
              let joinedPendingStop = false;
              // Untraced: runs once per lineage turn inside the interruptTurn span.
              const trackInterruptTarget = Effect.fnUntraced(function* (
                context: ActiveCodexTurnContext,
              ) {
                const fresh = yield* Deferred.make<void>();
                // An earlier Stop may still wait on this turn; replacing its waiter would strand it.
                const completion = yield* Ref.modify(turnWaiters, (current) => {
                  const pending = current.get(context.nativeTurnId);
                  return pending === undefined
                    ? [fresh, new Map(current).set(context.nativeTurnId, fresh)]
                    : [pending, current];
                });
                joinedPendingStop ||= completion !== fresh;
                yield* Ref.update(interruptingNativeTurns, (current) =>
                  new Set(current).add(context.nativeTurnId),
                );
                const target = { context, completion };
                interruptTargets.push(target);
                trackedInterruptNativeTurnIds.add(context.nativeTurnId);
                return target;
              });
              for (const context of interruptTargetContexts) {
                yield* trackInterruptTarget(context);
              }
              const runningCommands = yield* Ref.get(runningCommandItemsByTurn);
              for (const pending of (yield* Ref.get(pendingRuntimeRequests)).values()) {
                if (pending.type !== "approval" || pending.gatedItem === undefined) continue;
                const { context, itemId } = pending.gatedItem;
                if (!trackedInterruptNativeTurnIds.has(context.nativeTurnId)) continue;
                // Codex asks again for a command that already ran in the sandbox and failed.
                const command = runningCommands.get(context.nativeTurnId)?.get(itemId);
                if (command?.processId !== undefined || command?.aggregatedOutput) continue;
                (context.stoppedAwaitingApprovalItemIds ??= new Set()).add(itemId);
              }
              const registeredActiveTurns = yield* Ref.get(activeTurns);
              for (const target of interruptTargets) {
                if (registeredActiveTurns.get(target.context.nativeTurnId) !== target.context) {
                  yield* Deferred.succeed(target.completion, undefined);
                }
              }

              // Stop ends only runs whose turn was still active; a completed run keeps reading.
              const forgetStoppedRunReaders = (contexts: ReadonlyArray<ActiveCodexTurnContext>) =>
                forgetRunReaders(
                  contexts.filter((context) => !settledTurnContexts.includes(context)),
                );

              const cleanupInterruptState = Effect.gen(function* () {
                yield* Ref.update(turnWaiters, (current) => {
                  const updated = new Map(current);
                  for (const target of interruptTargets) {
                    updated.delete(target.context.nativeTurnId);
                  }
                  return updated;
                });
                yield* Ref.update(interruptingNativeTurns, (current) => {
                  const updated = new Set(current);
                  for (const target of interruptTargets) {
                    updated.delete(target.context.nativeTurnId);
                  }
                  return updated;
                });
                yield* Ref.update(runningCommandItemsByTurn, (current) => {
                  const updated = new Map(current);
                  for (const target of interruptTargets) {
                    if (settledTurnContexts.includes(target.context)) continue;
                    updated.delete(target.context.nativeTurnId);
                  }
                  return updated;
                });
                forgetStoppedRunReaders(interruptTargets.map((target) => target.context));
                yield* publishAwaitedCommandRosters();
              });

              const finalizeRemainingInterruptLineage = Effect.gen(function* () {
                while (true) {
                  const newlyDiscovered: Array<ActiveCodexTurnContext> = [];
                  const activeLineage = yield* turnTerminalizationPermit.withPermits(1)(
                    Effect.gen(function* () {
                      const lineage = Array.from((yield* Ref.get(activeTurns)).values()).filter(
                        inLineage,
                      );
                      for (const context of lineage) {
                        if (trackedInterruptNativeTurnIds.has(context.nativeTurnId)) {
                          continue;
                        }
                        yield* trackInterruptTarget(context);
                        newlyDiscovered.push(context);
                      }
                      return lineage;
                    }),
                  );
                  if (activeLineage.length === 0) {
                    return;
                  }
                  if (newlyDiscovered.length > 0) {
                    const completed = yield* Effect.forEach(
                      newlyDiscovered,
                      (context) =>
                        Effect.flatMap(getNativeThreadId(context.providerThread), (threadId) =>
                          requestTurnInterrupt({
                            threadId,
                            turnId: context.nativeTurnId,
                          }),
                        ).pipe(
                          Effect.catch((cause) =>
                            Effect.logWarning(
                              "orchestration-v2.codex-remaining-lineage-interrupt-failed",
                              {
                                nativeTurnId: context.nativeTurnId,
                                providerSessionId: input.providerSessionId,
                                cause,
                              },
                            ),
                          ),
                        ),
                      { concurrency: "unbounded", discard: true },
                    ).pipe(Effect.timeoutOption("10 seconds"));
                    if (Option.isNone(completed)) {
                      yield* Effect.logWarning(
                        "orchestration-v2.codex-remaining-lineage-interrupt-timeout",
                        {
                          nativeTurnIds: newlyDiscovered.map((context) => context.nativeTurnId),
                          providerSessionId: input.providerSessionId,
                        },
                      );
                    }
                  }
                  const completedAt = yield* DateTime.now;
                  for (const context of activeLineage) {
                    yield* finalizeCodexTurn({
                      context,
                      nativeTurnId: context.nativeTurnId,
                      status: "interrupted",
                      completedAt,
                    });
                  }
                }
              });

              const interruptLateDescendants = Effect.gen(function* () {
                const activeLineage = yield* turnTerminalizationPermit.withPermits(1)(
                  Effect.gen(function* () {
                    const lineage = Array.from((yield* Ref.get(activeTurns)).values()).filter(
                      (context) =>
                        !lineageRoots.includes(context) &&
                        inLineage(context) &&
                        !trackedInterruptNativeTurnIds.has(context.nativeTurnId),
                    );
                    for (const context of lineage) {
                      yield* trackInterruptTarget(context);
                    }
                    return lineage;
                  }),
                );
                const completed = yield* Effect.forEach(
                  activeLineage,
                  (context) =>
                    Effect.flatMap(getNativeThreadId(context.providerThread), (threadId) =>
                      requestTurnInterrupt({
                        threadId,
                        turnId: context.nativeTurnId,
                      }),
                    ),
                  { concurrency: "unbounded", discard: true },
                ).pipe(Effect.timeoutOption("10 seconds"));
                if (Option.isNone(completed)) {
                  yield* Effect.logWarning(
                    "orchestration-v2.codex-late-descendant-interrupt-timeout",
                    {
                      nativeTurnIds: activeLineage.map((context) => context.nativeTurnId),
                      providerSessionId: input.providerSessionId,
                    },
                  );
                }
              });

              const containedTerminalKeys = new Set<string>();
              const attemptedTerminalKeys = new Set<string>();
              const collectTrackedTerminals = Effect.fn("CodexAdapter.collectTrackedTerminals")(
                function* (targets: typeof interruptTargets) {
                  const trackedTerminals = new Map<
                    string,
                    { readonly nativeThreadId: string; readonly processId: string }
                  >();
                  const runningItems = yield* Ref.get(runningCommandItemsByTurn);
                  for (const target of targets) {
                    const nativeThreadId = yield* getNativeThreadId(target.context.providerThread);
                    const items = runningItems.get(target.context.nativeTurnId);
                    for (const item of items?.values() ?? []) {
                      if (item.processId !== undefined) {
                        trackedTerminals.set(`${nativeThreadId}:${item.processId}`, {
                          nativeThreadId,
                          processId: item.processId,
                        });
                      }
                    }
                  }
                  return trackedTerminals;
                },
              );
              const terminateTrackedTerminals = Effect.fn("CodexAdapter.terminateTrackedTerminals")(
                function* (targets: typeof interruptTargets) {
                  const trackedTerminals = yield* collectTrackedTerminals(targets);
                  const pendingTerminals = Array.from(trackedTerminals.entries())
                    .filter(([key]) => !containedTerminalKeys.has(key))
                    .sort(
                      ([leftKey], [rightKey]) =>
                        Number(attemptedTerminalKeys.has(leftKey)) -
                        Number(attemptedTerminalKeys.has(rightKey)),
                    );
                  return yield* Effect.forEach(
                    pendingTerminals,
                    ([key, { nativeThreadId, processId }]) =>
                      Effect.gen(function* () {
                        attemptedTerminalKeys.add(key);
                        yield* terminateBackgroundTerminal(nativeThreadId, processId);
                        containedTerminalKeys.add(key);
                      }).pipe(
                        Effect.as({ success: true as const }),
                        Effect.catch((error) => Effect.succeed({ success: false as const, error })),
                      ),
                  );
                },
              );
              const settleInterruptedLineage = Effect.gen(function* () {
                yield* interruptLateDescendants;
                yield* finalizeRemainingInterruptLineage;

                const terminationResults = yield* terminateTrackedTerminals(interruptTargets);
                const failedTermination = terminationResults.find((result) => !result.success);
                if (failedTermination !== undefined && !failedTermination.success) {
                  return yield* failedTermination.error;
                }
                yield* turnTerminalizationPermit.withPermits(1)(
                  Effect.gen(function* () {
                    const completedAt = yield* DateTime.now;
                    for (const target of interruptTargets) {
                      const context = target.context;
                      if ((yield* Ref.get(settledTurns)).get(context.nativeTurnId) !== context)
                        continue;
                      yield* terminalizeRunningCommandItems(
                        context,
                        context.nativeTurnId,
                        "interrupted",
                        completedAt,
                      );
                      yield* terminalizeRunningDynamicTools(
                        context,
                        context.nativeTurnId,
                        "interrupted",
                        completedAt,
                        true,
                      );
                      yield* terminalizeMcpCaptures(context, context.nativeTurnId);
                      yield* Ref.update(runningCommandItemsByTurn, (current) => {
                        const updated = new Map(current);
                        updated.delete(context.nativeTurnId);
                        return updated;
                      });
                      forgetStoppedRunReaders([context]);
                      yield* publishAwaitedCommandRosters();
                      yield* clearImageWork(context);
                      yield* releaseSettledTurnIfIdle(context.nativeTurnId);
                    }
                  }),
                );
              });
              // Codex may still be working, so a root stays open and marked interrupting.
              // Whatever ends it later (Codex, Force stop) settles the rest of this Stop.
              const deferToActiveRoots = Effect.gen(function* () {
                const registered = yield* Ref.get(activeTurns);
                const roots = interruptTargets.filter(
                  ({ context }) =>
                    lineageRoots.includes(context) &&
                    registered.get(context.nativeTurnId) === context,
                );
                if (roots.length === 0) return false;
                for (const { context } of roots) {
                  yield* Effect.logWarning("orchestration-v2.codex-interrupt-timeout", {
                    providerSessionId: input.providerSessionId,
                    providerThreadId: context.providerThread.id,
                    providerTurnId: context.providerTurnId,
                    nativeTurnId: context.nativeTurnId,
                  });
                }
                yield* Effect.forEach(roots, (target) => Deferred.await(target.completion), {
                  concurrency: "unbounded",
                  discard: true,
                }).pipe(
                  Effect.andThen(settleInterruptedLineage),
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Effect.void
                      : Effect.logWarning("orchestration-v2.codex-late-stop-settle-failed", {
                          providerSessionId: input.providerSessionId,
                          cause,
                        }),
                  ),
                  Effect.ensuring(cleanupInterruptState),
                  Effect.forkIn(scope),
                );
                return true;
              });

              const waitingForStart =
                pendingRetry !== undefined || activeTurn?.nativeStartReady !== undefined;
              const unconfirmed = yield* Effect.gen(function* () {
                // A delayed root must not keep already running children or their commands alive.
                const targets: Array<Effect.Effect<(typeof interruptTargets)[number] | undefined>> =
                  interruptTargets.map((target) => Effect.succeed(target));
                if (pendingRetry !== undefined) {
                  targets.push(
                    Effect.gen(function* () {
                      const retry = yield* Deferred.await(pendingRetry);
                      if (
                        retry === undefined ||
                        trackedInterruptNativeTurnIds.has(retry.nativeTurnId)
                      )
                        return;
                      if ((yield* Ref.get(activeTurns)).get(retry.nativeTurnId) !== retry) return;
                      lineageRoots.push(retry);
                      return yield* trackInterruptTarget(retry);
                    }),
                  );
                }
                const deliver = Effect.forEach(
                  targets,
                  (resolveTarget) =>
                    Effect.gen(function* () {
                      const target = yield* resolveTarget;
                      if (target === undefined) return;
                      const { context, completion } = target;
                      if (context.turnRetryPending !== undefined) {
                        yield* finalizeCodexTurn({
                          context,
                          nativeTurnId: context.nativeTurnId,
                          status: "interrupted",
                          completedAt: yield* DateTime.now,
                        });
                        return;
                      }
                      // Null start timestamps ACK queued turns; interruption must wait for turn/started.
                      if (context.nativeStartReady !== undefined) {
                        yield* Deferred.await(context.nativeStartReady);
                      }
                      if ((yield* Ref.get(activeTurns)).get(context.nativeTurnId) !== context) {
                        return;
                      }
                      const request = requestTurnInterrupt({
                        threadId: yield* getNativeThreadId(context.providerThread),
                        turnId: context.nativeTurnId,
                      });
                      // A terminal notification can arrive without an RPC reply. The waiter
                      // below still requires that notification before confirming Stop.
                      if (waitingForStart) {
                        yield* request.pipe(
                          Effect.raceFirst(Deferred.await(completion)),
                          Effect.timeoutOption(CODEX_STOP_CONFIRM_TIMEOUT_MS),
                        );
                      } else {
                        yield* request;
                      }
                    }).pipe(Effect.result),
                  { concurrency: waitingForStart ? "unbounded" : 1 },
                );
                const results = waitingForStart
                  ? (yield* Effect.all([deliver, terminateTrackedTerminals(interruptTargets)], {
                      concurrency: "unbounded",
                    }))[0]
                  : yield* deliver;
                for (const result of results) {
                  if (result._tag === "Failure") return yield* result.failure;
                }
                const [, completed] = yield* Effect.all(
                  [
                    terminateTrackedTerminals(interruptTargets),
                    Effect.forEach(
                      interruptTargets,
                      (target) => Deferred.await(target.completion),
                      { concurrency: "unbounded", discard: true },
                    ).pipe(Effect.timeoutOption(CODEX_STOP_CONFIRM_TIMEOUT_MS)),
                  ],
                  { concurrency: "unbounded" },
                );
                if (Option.isSome(completed) || !(yield* deferToActiveRoots)) {
                  yield* settleInterruptedLineage;
                  return false;
                }
                return true;
              }).pipe(
                Effect.onExit((exit) => {
                  if (Exit.isSuccess(exit)) return exit.value ? Effect.void : cleanupInterruptState;
                  const abandon = finalizeRemainingInterruptLineage.pipe(
                    Effect.ensuring(cleanupInterruptState),
                  );
                  // A rejected delayed interrupt can outlive its caller. The native turn
                  // still needs to confirm completion, just as for a repeated Stop.
                  return Cause.hasInterruptsOnly(exit.cause) ||
                    joinedPendingStop ||
                    waitingForStart ||
                    outlivingSubagents.length > 0
                    ? Effect.flatMap(deferToActiveRoots, (deferred) =>
                        deferred ? Effect.void : abandon,
                      )
                    : abandon;
                }),
              );
              if (unconfirmed) {
                return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                  driver: CODEX_PROVIDER,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId: turnInput.providerTurnId,
                  timeoutMs: CODEX_STOP_CONFIRM_TIMEOUT_MS,
                });
              }
            },
            (effect, requestedInput) =>
              Effect.acquireUseRelease(
                Effect.sync(() => {
                  const nativeThreadId = requestedInput.providerThread.nativeThreadRef?.nativeId;
                  if (nativeThreadId != null)
                    goalStops.set(nativeThreadId, (goalStops.get(nativeThreadId) ?? 0) + 1);
                  return nativeThreadId;
                }),
                () => effect,
                (nativeThreadId) =>
                  Effect.sync(() => {
                    if (nativeThreadId == null) return;
                    const stops = (goalStops.get(nativeThreadId) ?? 1) - 1;
                    if (stops > 0) goalStops.set(nativeThreadId, stops);
                    else goalStops.delete(nativeThreadId);
                  }),
              ).pipe(
                Effect.mapError((cause) =>
                  cause._tag === "ProviderAdapterInterruptTimeoutError"
                    ? cause
                    : new ProviderAdapter.ProviderAdapterInterruptError({
                        driver: CODEX_PROVIDER,
                        providerThreadId: requestedInput.providerThread.id,
                        providerTurnId: requestedInput.providerTurnId,
                        cause,
                      }),
                ),
              ),
            (stop, requestedInput) =>
              Effect.gen(function* () {
                const threadId = requestedInput.providerThread.nativeThreadRef?.nativeId;
                const active = yield* Ref.get(activeTurns);
                const turnId = latestRunTurnId(requestedInput.providerTurnId);
                const awaitingStart =
                  (threadId != null && turnContinuations.has(threadId)) ||
                  Array.from(active.values()).some(
                    (turn) =>
                      turn.providerTurnId === turnId &&
                      turn.nativeStartReady !== undefined &&
                      !Deferred.isDoneUnsafe(turn.nativeStartReady),
                  );
                if (!awaitingStart) return yield* stop;
                // Only the caller's wait expires. The session must still deliver Stop when
                // Codex identifies the retry or starts the queued turn.
                const delivery = yield* stop.pipe(Effect.forkIn(scope, { startImmediately: true }));
                return yield* Fiber.join(delivery).pipe(
                  Effect.timeoutOrElse({
                    duration: CODEX_STOP_CONFIRM_TIMEOUT_MS,
                    orElse: () =>
                      Effect.fail(
                        new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                          driver: CODEX_PROVIDER,
                          providerThreadId: requestedInput.providerThread.id,
                          providerTurnId: requestedInput.providerTurnId,
                          timeoutMs: CODEX_STOP_CONFIRM_TIMEOUT_MS,
                        }),
                      ),
                  }),
                );
              }),
          ),
          respondToRuntimeRequest: Effect.fn("CodexAdapter.respondToRuntimeRequest")(
            function* (requestInput) {
              const pending = (yield* Ref.get(pendingRuntimeRequests)).get(
                String(requestInput.requestId),
              );
              if (pending === undefined) {
                return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: CODEX_PROVIDER,
                  requestId: requestInput.requestId,
                  cause: toProtocolError(
                    `No pending Codex runtime request ${requestInput.requestId}.`,
                  ),
                });
              }
              if (pending.type === "user_input") {
                if (requestInput.decision === "cancel" || requestInput.decision === "decline") {
                  yield* Deferred.succeed(pending.answers, requestInput.decision);
                  return;
                }
                if (requestInput.answers === undefined) {
                  return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                    driver: CODEX_PROVIDER,
                    requestId: requestInput.requestId,
                    cause: toProtocolError(
                      `Codex user input request ${requestInput.requestId} requires answers.`,
                    ),
                  });
                }
                yield* Deferred.succeed(pending.answers, requestInput.answers);
                return;
              }
              if (requestInput.decision === undefined) {
                return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: CODEX_PROVIDER,
                  requestId: requestInput.requestId,
                  cause: toProtocolError(
                    `Codex ${pending.requestKind} request ${requestInput.requestId} requires an approval decision.`,
                  ),
                });
              }
              yield* Deferred.succeed(pending.decision, requestInput.decision);
            },
            (effect, requestInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  isProviderAdapterRuntimeRequestResponseError(cause)
                    ? cause
                    : new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                        driver: CODEX_PROVIDER,
                        requestId: requestInput.requestId,
                        cause,
                      }),
                ),
              ),
          ),
          uploadFeedback: Effect.fn("CodexAdapter.uploadFeedback")(
            function* (feedbackInput) {
              const threadId = yield* getNativeThreadId(feedbackInput.providerThread);
              const response = yield* ensureInitialized.pipe(
                Effect.andThen(
                  client.request("feedback/upload", {
                    classification: "bug",
                    includeLogs: true,
                    ...(feedbackInput.reason ? { reason: feedbackInput.reason } : {}),
                    threadId,
                  }),
                ),
              );
              return { feedbackId: response.threadId };
            },
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CODEX_PROVIDER,
                  detail: "Failed to upload Codex thread feedback.",
                  payload: cause,
                }),
            ),
          ),
          mcpApps,
          mcpSignIn: {
            // Codex reconnects every loaded thread's servers from their config, the thread-level
            // gateway entries included.
            reconnect: Effect.fn("CodexAdapter.mcpSignIn.reconnect")(function* ({ server }) {
              yield* ensureInitialized.pipe(
                Effect.andThen(client.request("config/mcpServer/reload", undefined)),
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
            start: Effect.fn("CodexAdapter.mcpSignIn.start")(
              function* ({ providerThread, server }) {
                const threadId = yield* getNativeThreadId(providerThread);
                // A notice can outlive its problem, as when another client signed the server in.
                const status = yield* ensureInitialized.pipe(
                  Effect.andThen(
                    withLoadedThread(
                      providerThread,
                      threadId,
                      client.request("mcpServerStatus/list", {
                        serverName: server,
                        threadId,
                        detail: "toolsAndAuthOnly",
                      }),
                    ),
                  ),
                  Effect.orElseSucceed(() => ({ data: [] })),
                );
                if (status.data.some((entry) => entry.runtimeStatus === "connected")) {
                  return { authorizationUrl: null };
                }
                // With the thread, Codex reconnects the server there once the sign-in succeeds.
                const { authorizationUrl } = yield* ensureInitialized.pipe(
                  Effect.andThen(
                    withLoadedThread(
                      providerThread,
                      threadId,
                      client.request("mcpServer/oauth/login", { name: server, threadId }),
                    ),
                  ),
                );
                const params = yield* Effect.try({
                  try: () => new URL(authorizationUrl).searchParams,
                  catch: () =>
                    new ProviderMcpSignInError({
                      server,
                      detail: `Codex returned a sign-in page for ${server} that T3 Code can't open.`,
                    }),
                });
                const redirectUri = params.get("redirect_uri");
                const state = params.get("state");
                if (redirectUri !== null && state !== null) {
                  mcpSignIns.set(server, {
                    redirectUri,
                    state,
                    succeeded: yield* Deferred.make<boolean>(),
                  });
                }
                return { authorizationUrl };
              },
              Effect.mapError((cause) =>
                isProviderMcpSignInError(cause)
                  ? cause
                  : new ProviderAdapter.ProviderAdapterProtocolError({
                      driver: CODEX_PROVIDER,
                      detail: "Failed to start a Codex MCP sign-in.",
                      payload: cause,
                    }),
              ),
            ),
            complete: Effect.fn("CodexAdapter.mcpSignIn.complete")(function* ({
              server,
              callbackUrl,
            }) {
              const fail = (detail: string) => new ProviderMcpSignInError({ server, detail });
              const signIn = mcpSignIns.get(server);
              if (signIn === undefined) return yield* fail(`Start the sign-in to ${server} again.`);
              // A browser on this machine may already have opened Codex's callback page.
              let delivered = true;
              if (!(yield* Deferred.isDone(signIn.succeeded))) {
                const callback = yield* Effect.try({
                  try: () => oauthCallbackUrl(callbackUrl, signIn.redirectUri, signIn.state),
                  catch: () =>
                    fail(
                      "That address isn't from this sign-in. Paste the address your browser went to after you approved.",
                    ),
                });
                if (!LOOPBACK_HOSTNAMES.has(callback.hostname)) {
                  return yield* fail(
                    `Codex takes this sign-in at ${callback.host}. Finish it in a browser that can reach that address.`,
                  );
                }
                // Codex listens on the machine it runs on, which may not be the browser's. Its
                // listener closes once a browser reached it, so a refused request can still win.
                delivered = yield* HttpClient.get(callback).pipe(
                  Effect.provide(FetchHttpClient.layer),
                  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
                  Effect.provideService(HttpClient.TracerPropagationEnabled, false),
                  Effect.timeout("10 seconds"),
                  Effect.as(true),
                  Effect.orElseSucceed(() => false),
                );
              }
              const succeeded = yield* Deferred.await(signIn.succeeded).pipe(
                Effect.timeoutOrElse({
                  duration: delivered ? "30 seconds" : "2 seconds",
                  orElse: () =>
                    Effect.fail(
                      fail(
                        delivered
                          ? `Codex didn't finish the sign-in to ${server}. Start again.`
                          : `Codex didn't take the sign-in to ${server}. Start again.`,
                      ),
                    ),
                }),
              );
              // A newer start may have replaced this sign-in while it finished.
              if (mcpSignIns.get(server) === signIn) mcpSignIns.delete(server);
              if (!succeeded) {
                return yield* fail(`${server} didn't accept the sign-in. Start again.`);
              }
            }),
          },
          readThreadSnapshot: Effect.fn("CodexAdapter.readThreadSnapshot")(
            function* (threadInput) {
              const threadId = yield* getNativeThreadId(threadInput.providerThread);
              const response = yield* ensureInitialized.pipe(
                Effect.andThen(client.request("thread/read", { threadId, includeTurns: true })),
              );
              return {
                providerThread: {
                  ...threadInput.providerThread,
                  nativeThreadRef: {
                    driver: CODEX_PROVIDER,
                    nativeId: response.thread.id,
                    strength: "strong" as const,
                  },
                  nativeConversationHeadRef: threadInput.providerThread.nativeConversationHeadRef,
                  updatedAt: codexTimestamp(response.thread.updatedAt),
                },
                messages: [],
                runtimeRequests: [],
                providerPayload: response.thread,
              };
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                      driver: CODEX_PROVIDER,
                      providerThreadId: threadInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          rollbackThread: Effect.fn("CodexAdapter.rollbackThread")(
            function* (threadInput) {
              const threadId = yield* getNativeThreadId(threadInput.providerThread);
              const rollbackTurns = yield* resolveCodexRollbackTurns(threadInput);
              const numTurns = rollbackTurns.length;
              const nativeConversationHeadRef =
                threadInput.target.type === "provider_turn"
                  ? threadInput.target.providerTurn.nativeTurnRef
                  : null;
              if (numTurns === 0) {
                return {
                  providerThread: {
                    ...threadInput.providerThread,
                    nativeConversationHeadRef,
                    status: "idle" as const,
                  },
                  messages: [],
                  runtimeRequests: [],
                };
              }
              const keptNativeTurnId = nativeConversationHeadRef?.nativeId ?? null;
              const nativeTurnIds = rollbackTurns.flatMap(
                (turn) => turn.nativeTurnRef?.nativeId ?? [],
              );
              if (keptNativeTurnId === null && nativeTurnIds.length === 0) {
                return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
                  driver: CODEX_PROVIDER,
                  providerThreadId: threadInput.providerThread.id,
                  cause: `Cannot roll back Codex thread ${threadId}: no recorded native turn IDs are available for the turns being removed.`,
                });
              }
              // Subagents can outlive the parent turn that spawned them; reverting only the
              // parent would leave them running commands against the restored workspace.
              // Loop so subagents that register while interrupts are in flight are stopped too.
              const stoppedSubagentTurns = new Set<ActiveCodexTurnContext>();
              const markedInterruptingNativeTurns = new Set<string>();
              yield* Effect.gen(function* () {
                while (true) {
                  const runningSubagentTurns = Array.from(
                    (yield* Ref.get(activeTurns)).values(),
                  ).filter(
                    (context) =>
                      !stoppedSubagentTurns.has(context) &&
                      isSubagentOfProviderThread(context, threadInput.providerThread.id),
                  );
                  if (runningSubagentTurns.length === 0) return;
                  // A child that completes before its interrupt lands must not wake the parent.
                  yield* Ref.update(interruptingNativeTurns, (current) => {
                    const updated = new Set(current);
                    for (const context of runningSubagentTurns) {
                      if (updated.has(context.nativeTurnId)) continue;
                      updated.add(context.nativeTurnId);
                      markedInterruptingNativeTurns.add(context.nativeTurnId);
                    }
                    return updated;
                  });
                  const interrupted = yield* Effect.forEach(
                    runningSubagentTurns,
                    (context) =>
                      Effect.flatMap(
                        getNativeThreadId(context.providerThread),
                        (subagentThreadId) =>
                          requestTurnInterrupt({
                            threadId: subagentThreadId,
                            turnId: context.nativeTurnId,
                          }),
                      ).pipe(
                        // Codex rejects the interrupt when the turn ended on its own meanwhile.
                        Effect.catch((cause) =>
                          Ref.get(activeTurns).pipe(
                            Effect.flatMap((turns) =>
                              turns.get(context.nativeTurnId) === context
                                ? Effect.fail(cause)
                                : Effect.void,
                            ),
                          ),
                        ),
                      ),
                    { concurrency: "unbounded", discard: true },
                  ).pipe(Effect.timeoutOption("10 seconds"));
                  if (Option.isNone(interrupted)) {
                    return yield* toProtocolError(
                      "Codex did not confirm stopping the thread's running subagents within 10 seconds; rollback was not applied.",
                    );
                  }
                  // Codex leaves a turn's unified exec commands running after turn/interrupt.
                  const runningItems = yield* Ref.get(runningCommandItemsByTurn);
                  for (const context of runningSubagentTurns) {
                    const subagentThreadId = yield* getNativeThreadId(context.providerThread);
                    for (const item of runningItems.get(context.nativeTurnId)?.values() ?? []) {
                      if (item.processId === undefined) continue;
                      yield* terminateBackgroundTerminal(subagentThreadId, item.processId);
                    }
                  }
                  const completedAt = yield* DateTime.now;
                  for (const context of runningSubagentTurns) {
                    stoppedSubagentTurns.add(context);
                    yield* finalizeCodexTurn({
                      context,
                      nativeTurnId: context.nativeTurnId,
                      status: "interrupted",
                      completedAt,
                    });
                  }
                }
              }).pipe(
                Effect.ensuring(
                  Effect.all([
                    Ref.update(interruptingNativeTurns, (current) => {
                      const updated = new Set(current);
                      for (const nativeTurnId of markedInterruptingNativeTurns) {
                        updated.delete(nativeTurnId);
                      }
                      return updated;
                    }),
                    // finalizeCodexTurn keeps these while the turn is marked interrupting.
                    Ref.update(runningCommandItemsByTurn, (current) => {
                      const updated = new Map(current);
                      for (const context of stoppedSubagentTurns) {
                        if (markedInterruptingNativeTurns.has(context.nativeTurnId)) {
                          updated.delete(context.nativeTurnId);
                        }
                      }
                      return updated;
                    }),
                  ]),
                ),
              );
              const { historyMode, loaded, cwd } = yield* ensureInitialized.pipe(
                Effect.andThen(readCodexThreadHistoryMetadata(client.raw, threadId)),
              );
              if (historyMode !== "paginated") {
                return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
                  driver: CODEX_PROVIDER,
                  providerThreadId: threadInput.providerThread.id,
                  cause: `Cannot roll back Codex thread ${threadId}: the thread uses legacy history, which Codex 0.156 cannot revert.`,
                });
              }
              // thread/revert requires the thread loaded in this app-server; resume after restart or idle release.
              // Like withLoadedThread, resume with the thread's saved model and cwd, not the session's.
              if (!loaded) {
                const mcpServerNames = yield* readMcpServerNames(cwd);
                const asyncCompaction = yield* backgroundCompactionEnabled;
                const mcpSession = yield* readThreadMcpSession(
                  threadInput.providerThread.appThreadId,
                  cwd,
                  mcpServerNames,
                );
                yield* resumeNativeThread(threadId, mcpServerNames, mcpSession, {
                  excludeTurns: true,
                  ...codexThreadRuntimeParams({
                    backgroundCompaction: asyncCompaction,
                    lateBackgroundCompaction: supportsCompactionThreshold,
                    mcpToolRefresh: supportsMcpToolRefresh,
                    threadId: threadInput.providerThread.appThreadId,
                    mcpSession,
                    mcpServerNames,
                  }),
                });
              }
              const response = yield* ensureInitialized.pipe(
                Effect.andThen(
                  keptNativeTurnId === null
                    ? revertCodexThreadFromKnownTurns(client, threadId, nativeTurnIds)
                    : revertCodexThreadAfterTurn(client, threadId, keptNativeTurnId, numTurns),
                ),
              );
              turnTokenUsageByThread.delete(threadId);
              return {
                providerThread: {
                  ...threadInput.providerThread,
                  nativeThreadRef: {
                    driver: CODEX_PROVIDER,
                    nativeId: response.thread.id,
                    strength: "strong" as const,
                  },
                  nativeConversationHeadRef,
                  status: "idle" as const,
                  updatedAt: codexTimestamp(response.thread.updatedAt),
                },
                messages: [],
                runtimeRequests: [],
                providerPayload: response.thread,
              };
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterRollbackThreadError({
                      driver: CODEX_PROVIDER,
                      providerThreadId: threadInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          forkThread: Effect.fn("CodexAdapter.forkThread")(
            function* (threadInput) {
              const threadId = yield* getNativeThreadId(threadInput.sourceProviderThread);
              const boundary = yield* resolveCodexForkBoundary(threadInput);
              const mcpServerNames = yield* readMcpServerNames(threadInput.runtimePolicy?.cwd);
              const forkBackgroundCompaction = yield* backgroundCompactionEnabled;
              const mcpSession = yield* readThreadMcpSession(
                threadInput.targetThreadId,
                threadInput.runtimePolicy?.cwd,
                mcpServerNames,
              );
              const loadId = String(++loadSequence);
              const fork = client.request("thread/fork", {
                threadId,
                excludeTurns: true,
                ...(boundary.lastTurnId === undefined ? {} : { lastTurnId: boundary.lastTurnId }),
                ...withListenerOwner(
                  codexThreadRuntimeParams({
                    backgroundCompaction: forkBackgroundCompaction,
                    lateBackgroundCompaction: supportsCompactionThreshold,
                    mcpToolRefresh: supportsMcpToolRefresh,
                    threadId: threadInput.targetThreadId,
                    mcpSession,
                    mcpServerNames,
                    ...(threadInput.modelSelection === undefined
                      ? {}
                      : {
                          modelSelection: threadInput.modelSelection,
                          reasoningEffort: codexReasoningEffort(
                            adapterOptions.models === undefined ? [] : yield* adapterOptions.models,
                            threadInput.modelSelection,
                          ),
                        }),
                    ...(threadInput.runtimePolicy === undefined
                      ? {}
                      : { runtimePolicy: threadInput.runtimePolicy }),
                  }),
                  loadId,
                ),
              });
              const response = yield* ensureInitialized.pipe(
                Effect.andThen(
                  fork.pipe(
                    Effect.catchTags({
                      CodexAppServerRequestError: (cause) =>
                        /\bsession \S+ is archived\b|\bcodex unarchive\b/i.test(cause.errorMessage)
                          ? client.raw.request("thread/unarchive", { threadId }).pipe(
                              Effect.tap(() => Effect.sync(() => archivedThreads.delete(threadId))),
                              Effect.andThen(fork),
                            )
                          : Effect.fail(cause),
                    }),
                  ),
                ),
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterForkThreadError({
                      driver: CODEX_PROVIDER,
                      providerThreadId: threadInput.sourceProviderThread.id,
                      cause,
                    }),
                ),
              );
              recordLoad(
                response.thread.id,
                mcpServerNames,
                forkBackgroundCompaction,
                mcpSession,
                loadId,
              );
              let forkedThread = response.thread;
              if (boundary.rollbackTurnCount > 0) {
                const { historyMode } = yield* ensureInitialized.pipe(
                  Effect.andThen(readCodexThreadHistoryMetadata(client.raw, response.thread.id)),
                );
                if (historyMode !== "paginated") {
                  return yield* new ProviderAdapter.ProviderAdapterForkThreadError({
                    driver: CODEX_PROVIDER,
                    providerThreadId: threadInput.sourceProviderThread.id,
                    cause: `Cannot fork Codex thread ${threadId} at provider turn ${threadInput.providerTurnId}: the source turn has no native Codex turn reference, and the forked thread uses legacy history which Codex 0.156 cannot revert.`,
                  });
                }
                forkedThread = (yield* ensureInitialized.pipe(
                  Effect.andThen(
                    revertCodexThread(client, response.thread.id, boundary.rollbackTurnCount),
                  ),
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterForkThreadError({
                        driver: CODEX_PROVIDER,
                        providerThreadId: threadInput.sourceProviderThread.id,
                        cause,
                      }),
                  ),
                )).thread;
              }
              return providerThreadFromCodexThread({
                appThreadId: threadInput.targetThreadId,
                idAllocator,
                ownerNodeId: threadInput.ownerNodeId ?? null,
                providerSessionId: input.providerSessionId,
                providerInstanceId: adapterOptions.instanceId,
                thread: forkedThread,
                forkedFrom: {
                  providerThreadId: threadInput.sourceProviderThread.id,
                  ...(threadInput.providerTurnId === undefined
                    ? {}
                    : { providerTurnId: threadInput.providerTurnId }),
                },
              });
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterForkThreadError({
                      driver: CODEX_PROVIDER,
                      providerThreadId: threadInput.sourceProviderThread.id,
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
                driver: CODEX_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        ),
    ),
  });
});
