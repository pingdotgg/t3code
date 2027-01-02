import type {
  AgentMessage,
  InteractionUpdate,
  McpServerConfig,
  RunResult,
  SDKModel,
  SDKUserMessage,
  SettingSource,
  ToolCall,
} from "@cursor/sdk";
import { isSkillDisabled } from "@t3tools/shared/agentTools";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { viewedImagePreviewPath } from "@t3tools/shared/mediaPreview";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { formatReadToolLabel, formatSearchToolLabel } from "@t3tools/shared/toolActivity";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { mcpServerVariableRecord } from "@t3tools/contracts/agentTools";
import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2PlanStep,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  defaultInstanceIdForDriver,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { cursorTurnFailure, cursorUsageLimitResetAt } from "./limitFailure.ts";
import * as Cache from "effect/Cache";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { backgroundWorkNotification } from "@t3tools/provider-core/server/notification";
import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import { makeCursorApprovals, T3_MCP_SERVER } from "./approvals.ts";
import type { CursorEnabledPlugin } from "./enabledPlugins.ts";
import { isCursorQuestionCall } from "./questions.ts";
import { CursorDeliveredInstructions, type ToolAccess } from "./deliveredInstructions.ts";
import {
  applyGoalControl,
  continuesGoal,
  CursorRunGoal,
  idleGoal,
  nativeRunAt,
  parseCursorGoalCommand,
  startGoalPrompt,
} from "./goals.ts";
import type { CursorNativeGoal } from "./nativeGoal.ts";
import { CursorTransportFailure } from "./transportFailure.ts";
import {
  cursorContextWindowTokens,
  cursorSdkModelSelection,
  cursorSdkReasoningEffort,
} from "./sdkModel.ts";
import {
  appendCursorInvokedSkills,
  cursorInvokedSkillNames,
  discoverCursorSkills,
  rewriteCursorSkillMentions,
} from "./skills.ts";
import { CursorGeneratedImages, cursorGeneratedImagePath } from "./generatedImages.ts";
import {
  cursorWebSearchItem,
  cursorWebToolCall,
  type CursorToolCall,
  isCursorWebTool,
} from "./webTools.ts";
import {
  canReuseWorkspaceEnvironment,
  isCursorBackgroundWorkBlocksRestartError,
  withWorkspaceEnvironment,
} from "./workerEnvironment.ts";
import { cursorWorkspaceMcpServers } from "./workspaceMcpServers.ts";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  knownProviderFailureMessage,
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@t3tools/provider-core/server/failure";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@t3tools/provider-core/server/attachmentPrompt";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import { CursorRunUsage } from "./runUsage.ts";
import { isCursorSdkError } from "./sdk.ts";
export { cursorSdkModelSelection } from "./sdkModel.ts";

import { CursorProviderCapabilities } from "./capabilities.ts";

const CURSOR_DRIVER_KIND = CursorAgentSdk.CURSOR_PROVIDER;
export const CURSOR_DEFAULT_INSTANCE_ID = defaultInstanceIdForDriver(CURSOR_DRIVER_KIND);

export interface CursorRuntimeAgentPolicy {
  readonly autoReview: boolean;
  readonly sandboxEnabled: boolean;
  /** The user decides what the SDK would otherwise refuse. */
  readonly asksApproval: boolean;
}

export function cursorRuntimeAgentPolicy(
  runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
  platform: NodeJS.Platform,
): CursorRuntimeAgentPolicy {
  const sandboxPolicyType =
    typeof runtimePolicy.sandboxPolicy === "object" &&
    runtimePolicy.sandboxPolicy !== null &&
    "type" in runtimePolicy.sandboxPolicy &&
    typeof runtimePolicy.sandboxPolicy.type === "string"
      ? runtimePolicy.sandboxPolicy.type
      : undefined;
  const autoReview =
    runtimePolicy.approvalPolicy === undefined
      ? runtimePolicy.runtimeMode === "approval-required" || runtimePolicy.runtimeMode === "auto"
      : runtimePolicy.approvalPolicy !== "never";
  // The Windows SDK has no filesystem sandbox; omit the default only when
  // Auto-review still gates execution. Explicit policies remain authoritative.
  const sandboxEnabled =
    runtimePolicy.sandboxPolicy === undefined
      ? runtimePolicy.runtimeMode !== "full-access" && !(platform === "win32" && autoReview)
      : sandboxPolicyType !== "dangerFullAccess";
  return {
    autoReview,
    sandboxEnabled,
    // Only where the SDK refuses on its own, so a run that lacks the handler refuses too.
    // `never` keeps those refusals, as Codex's `never` refuses instead of asking.
    asksApproval: (autoReview || sandboxEnabled) && runtimePolicy.approvalPolicy !== "never",
  };
}

export function cursorMcpServers(
  session: McpProviderSession.McpProviderSessionConfig | undefined,
): Record<string, McpServerConfig> | undefined {
  if (session === undefined) {
    return undefined;
  }
  const servers = session.tools?.servers ?? [];
  return {
    ...Object.fromEntries(
      servers.map((server): [string, McpServerConfig] => [
        server.name,
        server.transport.type === "stdio"
          ? {
              type: "stdio",
              command: server.transport.command,
              args: [...server.transport.args],
              env: mcpServerVariableRecord(server.transport.env),
            }
          : {
              type: "http",
              url: server.transport.url,
              headers: mcpServerVariableRecord(server.transport.headers),
            },
      ]),
    ),
    [T3_MCP_SERVER]: {
      type: "http",
      url: session.endpoint,
      headers: {
        Authorization: session.authorizationHeader,
      },
    },
  };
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
    driver: CursorAgentSdk.CURSOR_PROVIDER,
    providerInstanceId: input.providerInstanceId,
    status: "ready",
    cwd: input.cwd ?? process.cwd(),
    model: input.model,
    capabilities: CursorProviderCapabilities,
    createdAt: input.now,
    updatedAt: input.now,
    lastError: null,
  };
}

function makeProviderThread(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly appThreadId: OrchestrationV2ProviderThread["appThreadId"];
  readonly providerSessionId: OrchestrationV2ProviderThread["providerSessionId"];
  readonly nativeThreadId: string;
  readonly storeCwd: string;
  readonly ownerNodeId?: OrchestrationV2ProviderThread["ownerNodeId"];
  readonly forkedFrom?: OrchestrationV2ProviderThread["forkedFrom"];
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderThread {
  return {
    id: input.idAllocator.derive.providerThread({
      driver: CursorAgentSdk.CURSOR_PROVIDER,
      nativeThreadId: input.nativeThreadId,
    }),
    driver: CursorAgentSdk.CURSOR_PROVIDER,
    providerInstanceId: input.providerInstanceId,
    providerSessionId: input.providerSessionId,
    appThreadId: input.appThreadId,
    ownerNodeId: input.ownerNodeId ?? null,
    nativeThreadRef: {
      driver: CursorAgentSdk.CURSOR_PROVIDER,
      nativeId: input.nativeThreadId,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    nativeMetadata: { cursorStoreCwd: input.storeCwd },
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: input.forkedFrom ?? null,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

function nativeThreadId(providerThread: OrchestrationV2ProviderThread): string {
  const id = providerThread.nativeThreadRef?.nativeId;
  if (id === null || id === undefined) {
    throw new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CursorAgentSdk.CURSOR_PROVIDER,
      detail: `Provider thread ${providerThread.id} is missing its Grok Build agent id.`,
    });
  }
  return id;
}

/** The SDK loads no CLI settings unless `settingSources` is supplied. */
const CURSOR_AGENT_SETTING_SOURCES = [
  "project",
  "user",
  "team",
  "mdm",
  "plugins",
] as const satisfies ReadonlyArray<SettingSource>;

/**
 * Whether the checkout's own Cursor config (settings, hooks, MCP servers, plugins) may load: only
 * unrestricted turns. Other turns get the checkout's rules through the request context. The
 * @cursor/sdk patch ties plugins declared in `.cursor/settings.json` to the `"project"` source.
 */
function cursorLoadsProjectConfig(
  runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
  platform: NodeJS.Platform,
): boolean {
  const policy = cursorRuntimeAgentPolicy(runtimePolicy, platform);
  return (
    runtimePolicy.runtimeMode === "full-access" && !policy.autoReview && !policy.sandboxEnabled
  );
}

export function makeCursorAgentOptions(input: {
  readonly apiKey?: string;
  readonly modelSelection: ModelSelection;
  readonly models?: ReadonlyArray<ServerProviderModel>;
  readonly sdkModels?: ReadonlyArray<SDKModel>;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
  readonly threadId: ThreadId;
  readonly platform: NodeJS.Platform;
  readonly captain?: boolean;
}): CursorAgentSdk.CursorAgentSdkOpenInput["options"] {
  const policy = cursorRuntimeAgentPolicy(input.runtimePolicy, input.platform);
  return {
    model: cursorSdkModelSelection(input.modelSelection, input.models, input.sdkModels),
    name: `T3 Code ${input.threadId}`,
    mode: input.runtimePolicy.interactionMode === "plan" ? "plan" : "agent",
    // The SDK approves the agent's own mode switches and reports none of them, so only T3 sets
    // the mode. The SDK keeps this per open agent, while T3 can change the mode on any turn.
    disallowedTools: ["switchMode"],
    // A captain only coordinates through T3's MCP tools. The SDK does not save this limit.
    ...(input.captain === true ? { tools: ["mcp"] } : {}),
    ...(input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
    local: {
      ...(input.runtimePolicy.cwd === null ? {} : { cwd: input.runtimePolicy.cwd }),
      // Every workspace folder, inside `cwd` too: the SDK reads a folder's AGENTS.md and
      // .cursor/rules only from workspace dirs. Cursor applies those of a folder inside `cwd`
      // as nested rules, once the agent works in that folder, not from the first turn.
      ...(input.runtimePolicy.workspace === undefined
        ? {}
        : {
            dirs: [
              ...new Set([
                ...input.runtimePolicy.workspace.folders.map((folder) => folder.path),
                ...input.runtimePolicy.workspace.extraRoots,
              ]),
            ],
          }),
      autoReview: policy.autoReview,
      // A captain loads only enterprise hooks. Other sources add MCP servers, hooks and skills.
      // The user's own rules come through the request context.
      settingSources:
        input.captain === true
          ? ["mdm"]
          : cursorLoadsProjectConfig(input.runtimePolicy, input.platform)
            ? [...CURSOR_AGENT_SETTING_SOURCES]
            : CURSOR_AGENT_SETTING_SOURCES.filter((source) => source !== "project"),
      sandboxOptions: {
        enabled: policy.sandboxEnabled,
      },
      enableAgentRetries: true,
    },
  };
}

class CursorModelUnavailableError extends Schema.TaggedError<CursorModelUnavailableError>()(
  "CursorModelUnavailableError",
  {
    model: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Grok Build cannot run the model "${this.model}". Choose a model available in your Grok Build account, or use OpenCode for OpenRouter and other API-key models.`;
  }
}

/** A compaction that could not start on the model a background shell kept. */
class CursorCompactionKeptModelError extends Schema.TaggedError<CursorCompactionKeptModelError>()(
  "CursorCompactionKeptModelError",
  {
    keptModel: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const known = knownProviderFailureMessage(this.cause);
    return known === undefined ? this.keptModel : `${this.keptModel} ${known}`;
  }
}

function cursorBlockedMcpServersNotice(servers: ReadonlyArray<string>): string {
  const others = servers.filter((server) => server !== T3_MCP_SERVER);
  return [
    ...(servers.includes(T3_MCP_SERVER)
      ? [
          "Your Grok Build team's MCP policy blocks T3 Code's MCP server, so Grok Build runs in this thread without T3 Code tools such as delegation, thread tools, and device control. A Grok Build team admin can allow the t3-code server.",
        ]
      : []),
    ...(others.length === 0
      ? []
      : [
          `Your Grok Build team's MCP policy blocks ${others.join(", ")}, so Grok Build runs without ${others.length === 1 ? "that server" : "those servers"}.`,
        ]),
  ].join("\n\n");
}

class CursorSandboxUnavailableError extends Schema.TaggedError<CursorSandboxUnavailableError>()(
  "CursorSandboxUnavailableError",
  {
    platform: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.platform === "win32"
      ? "Grok Build has no command sandbox on Windows, and this thread's access mode needs one. Switch the thread to Supervised, Auto, or Full access."
      : 'Grok Build could not start its command sandbox on this host. On Ubuntu 23.10 and later, AppArmor blocks it until you add a profile: follow "Sandbox blocked on Ubuntu" in https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-grok.md, then restart T3 Code. Full access runs without the sandbox.';
  }
}

class CursorSignInRejectedError extends Schema.TaggedError<CursorSignInRejectedError>()(
  "CursorSignInRejectedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Grok Build rejected your sign-in or API key. Sign in again or update CURSOR_API_KEY in provider settings, then retry the turn.";
  }
}

// Uncoded SDK rejections are identifiable only by message text.
const classifyCursorRejection =
  (modelSelection: ModelSelection, platform: NodeJS.Platform) =>
  (error: CursorAgentSdk.CursorAgentSdkRunnerError) => {
    if (CursorAgentSdk.cursorSandboxUnsupported(error.cause)) {
      return new CursorSandboxUnavailableError({ platform, cause: error.cause });
    }
    if (isCursorSdkError(error.cause, "AuthenticationError")) {
      return new CursorSignInRejectedError({ cause: error.cause });
    }
    return isCursorSdkError(error.cause, "ConfigurationError") &&
      error.cause.message.startsWith("Cannot use this model:")
      ? new CursorModelUnavailableError({ model: modelSelection.model, cause: error.cause })
      : error;
  };

function stableJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function unknownRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nestedString(value: unknown, keys: ReadonlyArray<string>): string | undefined {
  let current: unknown = value;
  for (const key of keys) {
    current = unknownRecord(current)?.[key];
  }
  return typeof current === "string" ? current : undefined;
}

function cursorToolFailed(toolCall: CursorToolCall): boolean {
  if (toolCall.result?.status === "error") {
    return true;
  }
  // The SDK reports a shell command that exits non-zero as a success.
  if (toolCall.type === "shell" && toolCall.result?.status === "success") {
    return toolCall.result.value.exitCode !== 0;
  }
  return toolCall.type === "mcp" && toolCall.result?.status === "success"
    ? toolCall.result.value.isError
    : false;
}

function cursorToolOutput(toolCall: CursorToolCall): unknown {
  const result = toolCall.result;
  if (result === undefined) {
    return undefined;
  }
  if (toolCall.type === "mcp" && toolCall.result?.status === "success") {
    return {
      ...toolCall.result.value,
      content: toolCall.result.value.content.flatMap((part) => [
        ...(part.text === undefined ? [] : [{ type: "text", text: part.text.text }]),
        ...(part.image === undefined
          ? []
          : [{ type: "image", mimeType: part.image.mimeType, data: part.image.data }]),
      ]),
    };
  }
  return result.status === "success" ? result.value : result.error;
}

const CURSOR_ERROR_CONTEXT_KEYS = new Set(["command", "workingDirectory", "isReadonly", "path"]);

/** The SDK sends `message`; the steps saved for a subagent hold `error` or `errorMessage`. */
function cursorErrorReason(error: unknown): string | undefined {
  const [reason, ...others] = Object.entries(unknownRecord(error) ?? {}).filter(
    ([key]) => !CURSOR_ERROR_CONTEXT_KEYS.has(key),
  );
  if (reason === undefined || others.length > 0) return undefined;
  const [key, text] = reason;
  return ["message", "error", "errorMessage"].includes(key) &&
    typeof text === "string" &&
    text.trim().length > 0
    ? text
    : undefined;
}

function cursorToolOutputText(toolCall: CursorToolCall): string {
  if (toolCall.type === "shell" && toolCall.result?.status === "success") {
    return [toolCall.result.value.stdout, toolCall.result.value.stderr]
      .filter((part) => part.length > 0)
      .join("\n");
  }
  if (toolCall.type === "mcp" && toolCall.result?.status === "success") {
    return toolCall.result.value.content
      .flatMap((part) => (part.text === undefined ? [] : [part.text.text]))
      .join("\n");
  }
  const output = cursorToolOutput(toolCall);
  if (output === undefined) {
    return "";
  }
  if (typeof output === "string") {
    return output;
  }
  return (
    (toolCall.result?.status === "error" ? cursorErrorReason(output) : undefined) ??
    stableJson(output)
  );
}

function cursorToolName(toolCall: ToolCall): string {
  if (toolCall.type !== "mcp") {
    return toolCall.type;
  }
  const provider = toolCall.args.providerIdentifier ?? "mcp";
  const tool = toolCall.args.toolName ?? "unknown";
  return `mcp__${provider}__${tool}`;
}

function cursorToolFileName(toolCall: ToolCall): string {
  switch (toolCall.type) {
    case "write":
    case "delete":
    case "read":
    case "edit":
    case "ls": {
      // Models sometimes emit these without a path; the wire schema needs a non-blank name.
      const filePath: unknown = toolCall.args.path;
      return typeof filePath === "string" && filePath.trim().length > 0 ? filePath : toolCall.type;
    }
    default:
      return cursorToolName(toolCall);
  }
}

function cursorToolSearchPattern(toolCall: ToolCall): string | undefined {
  switch (toolCall.type) {
    case "glob":
      return toolCall.args.globPattern;
    case "grep":
      return toolCall.args.pattern;
    case "semSearch":
      return toolCall.args.query;
    case "ls":
      return toolCall.args.path;
    case "readLints":
      return toolCall.args.paths.join(", ");
    default:
      return undefined;
  }
}

type CursorLsDirectoryNode = Extract<
  Extract<ToolCall, { readonly type: "ls" }>["result"],
  { readonly status: "success" }
>["value"]["directoryTreeRoot"];

function cursorLsSearchResults(
  node: CursorLsDirectoryNode,
  path: Path.Path,
): ReadonlyArray<{ readonly fileName: string }> {
  return [
    ...node.childrenFiles.map((file) => ({ fileName: path.join(node.absPath, file.name) })),
    ...node.childrenDirs.flatMap((child) => cursorLsSearchResults(child, path)),
  ];
}

function cursorToolSearchResults(
  toolCall: ToolCall,
  path: Path.Path,
): ReadonlyArray<{
  readonly fileName: string;
  readonly line?: number;
  readonly column?: number;
  readonly preview?: string;
}> {
  if (toolCall.result?.status !== "success") {
    return [];
  }
  switch (toolCall.type) {
    case "glob":
      return toolCall.result.value.files.map((fileName) => ({ fileName }));
    case "grep":
      return Object.values(toolCall.result.value.workspaceResults ?? {}).flatMap((result) => {
        if (result.type === "files") {
          return result.output.files.map((fileName) => ({ fileName }));
        }
        if (result.type === "count") {
          return result.output.counts.map((entry) => ({
            fileName: entry.file,
            preview: `${entry.count} ${entry.count === 1 ? "match" : "matches"}`,
          }));
        }
        return result.output.matches.map((entry) => ({
          fileName: entry.file,
          ...(entry.lineNumber === undefined ? {} : { line: entry.lineNumber }),
          preview: entry.line,
        }));
      });
    case "ls":
      return cursorLsSearchResults(toolCall.result.value.directoryTreeRoot, path);
    case "readLints":
      return toolCall.result.value.fileDiagnostics.flatMap((file) =>
        file.diagnostics.map((diagnostic) => {
          const line = diagnostic.range?.start?.line;
          const character = diagnostic.range?.start?.character;
          const hasLine = typeof line === "number" && Number.isInteger(line) && line >= 0;
          return {
            fileName: file.path,
            ...(hasLine ? { line: line + 1 } : {}),
            ...(hasLine &&
            typeof character === "number" &&
            Number.isInteger(character) &&
            character >= 0
              ? { column: character + 1 }
              : {}),
            preview: diagnostic.message,
          };
        }),
      );
    case "semSearch":
      return [
        {
          fileName: "semantic-search",
          preview: toolCall.result.value.results,
        },
      ];
    default:
      return [];
  }
}

function cursorTodoSteps(
  toolCall: Extract<ToolCall, { readonly type: "updateTodos" }>,
): ReadonlyArray<OrchestrationV2PlanStep> {
  const todos =
    toolCall.result?.status === "success" ? toolCall.result.value.todos : toolCall.args.todos;
  return todos
    .filter((todo) => todo.status !== "cancelled" && todo.content.trim().length > 0)
    .map((todo, index) => ({
      id: `todo-${index + 1}`,
      text: todo.content,
      status:
        todo.status === "inProgress"
          ? "running"
          : todo.status === "completed"
            ? "completed"
            : "pending",
    }));
}

function assistantTextsFromConversationSteps(steps: ReadonlyArray<unknown>): ReadonlyArray<string> {
  return steps.flatMap((step) => {
    const record = unknownRecord(step);
    if (record?.type === "assistantMessage") {
      const text = nestedString(record, ["message", "text"]);
      return text === undefined || text.length === 0 ? [] : [text];
    }
    const text = nestedString(record, ["assistantMessage", "text"]);
    return text === undefined || text.length === 0 ? [] : [text];
  });
}

function nestedToolResult<Value = Record<string, unknown>>(
  rawResult: unknown,
  mapSuccess: (success: Record<string, unknown>) => Value = (success) => success as Value,
):
  | { readonly status: "success"; readonly value: Value }
  | { readonly status: "error"; readonly error: unknown }
  | undefined {
  const result = unknownRecord(rawResult);
  if (result === undefined) {
    return undefined;
  }
  const success = unknownRecord(result.success);
  if (success !== undefined) {
    return {
      status: "success",
      value: mapSuccess(success),
    };
  }
  return {
    status: "error",
    error: result.error ?? result.permissionDenied ?? result,
  };
}

function nestedGrepWorkspaceResults(success: Record<string, unknown>): Record<string, unknown> {
  const workspaces = unknownRecord(success.workspaceResults);
  if (workspaces === undefined) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(workspaces).map(([workspace, rawWorkspaceResult]) => {
      const workspaceResult = unknownRecord(rawWorkspaceResult);
      const content = unknownRecord(workspaceResult?.content);
      const rawMatches = Array.isArray(content?.matches) ? content.matches : [];
      const matches = rawMatches.flatMap((rawFileMatch) => {
        const fileMatch = unknownRecord(rawFileMatch);
        const file = typeof fileMatch?.file === "string" ? fileMatch.file : "";
        const lineMatches = Array.isArray(fileMatch?.matches) ? fileMatch.matches : [];
        return lineMatches.flatMap((rawLineMatch) => {
          const lineMatch = unknownRecord(rawLineMatch);
          if (lineMatch === undefined) {
            return [];
          }
          const line = typeof lineMatch.content === "string" ? lineMatch.content : undefined;
          if (file.length === 0 || line === undefined) {
            return [];
          }
          return [
            {
              file,
              line,
              ...(typeof lineMatch.lineNumber === "number"
                ? { lineNumber: lineMatch.lineNumber }
                : {}),
            },
          ];
        });
      });
      return [
        workspace,
        {
          type: "content",
          output: {
            matches,
            totalMatches:
              typeof content?.totalMatchedLines === "number"
                ? content.totalMatchedLines
                : matches.length,
          },
        },
      ];
    }),
  );
}

function nestedArray(value: unknown): ReadonlyArray<unknown> {
  return Array.isArray(value) ? value : [];
}

function nestedLsDirectory(rawNode: unknown): CursorLsDirectoryNode {
  const node = unknownRecord(rawNode);
  return {
    absPath: typeof node?.absPath === "string" ? node.absPath : "",
    childrenDirs: nestedArray(node?.childrenDirs).map(nestedLsDirectory),
    childrenFiles: nestedArray(node?.childrenFiles).flatMap((rawFile) => {
      const name = unknownRecord(rawFile)?.name;
      return typeof name === "string" ? [{ name }] : [];
    }),
    childrenWereProcessed: node?.childrenWereProcessed === true,
    fullSubtreeExtensionCounts: Object.fromEntries(
      Object.entries(unknownRecord(node?.fullSubtreeExtensionCounts) ?? {}).filter(
        (entry): entry is [string, number] => typeof entry[1] === "number",
      ),
    ),
    numFiles: typeof node?.numFiles === "number" ? node.numFiles : 0,
  };
}

function nestedToolCallFromEnvelope(
  envelope: Record<string, unknown>,
): { readonly callId: string | undefined; readonly toolCall: CursorToolCall } | undefined {
  const callId = typeof envelope.toolCallId === "string" ? envelope.toolCallId : undefined;
  const wrapperEntry = Object.entries(envelope).find(([key]) => key.endsWith("ToolCall"));
  if (wrapperEntry === undefined) {
    return undefined;
  }
  const [wrapperName, rawCall] = wrapperEntry;
  const call = unknownRecord(rawCall);
  if (call === undefined) {
    return undefined;
  }
  const args = unknownRecord(call.args) ?? {};

  switch (wrapperName) {
    case "readToolCall": {
      const success = unknownRecord(unknownRecord(call.result)?.success);
      const path =
        typeof args.path === "string"
          ? args.path
          : typeof success?.path === "string"
            ? success.path
            : "<unknown path>";
      return {
        callId,
        toolCall: {
          type: "read",
          args: { path },
          result: nestedToolResult(call.result, (value) => ({
            content: typeof value.content === "string" ? value.content : "",
            totalLines: typeof value.totalLines === "number" ? value.totalLines : 0,
            fileSize: typeof value.fileSize === "number" ? value.fileSize : 0,
          })),
        } as unknown as ToolCall,
      };
    }
    case "globToolCall":
      return {
        callId,
        toolCall: {
          type: "glob",
          args: {
            globPattern: typeof args.globPattern === "string" ? args.globPattern : "**/*",
            ...(typeof args.targetDirectory === "string"
              ? { targetDirectory: args.targetDirectory }
              : {}),
          },
          result: nestedToolResult(call.result, (value) => ({
            files: Array.isArray(value.files)
              ? value.files.filter((file): file is string => typeof file === "string")
              : [],
            totalFiles: typeof value.totalFiles === "number" ? value.totalFiles : 0,
            clientTruncated: false,
            ripgrepTruncated: false,
          })),
        } as unknown as ToolCall,
      };
    case "grepToolCall":
      return {
        callId,
        toolCall: {
          type: "grep",
          args: {
            pattern: typeof args.pattern === "string" ? args.pattern : "",
            ...(typeof args.path === "string" ? { path: args.path } : {}),
            ...(typeof args.glob === "string" ? { glob: args.glob } : {}),
            ...(typeof args.outputMode === "string" ? { outputMode: args.outputMode } : {}),
            ...(typeof args.caseInsensitive === "boolean"
              ? { caseInsensitive: args.caseInsensitive }
              : {}),
            ...(typeof args.offset === "number" ? { offset: args.offset } : {}),
            ...(typeof args.multiline === "boolean" ? { multiline: args.multiline } : {}),
          },
          result: nestedToolResult(call.result, (value) => ({
            workspaceResults: nestedGrepWorkspaceResults(value),
          })),
        } as unknown as ToolCall,
      };
    case "shellToolCall": {
      const rawResult = unknownRecord(call.result);
      const permissionDenied = unknownRecord(rawResult?.permissionDenied);
      const command =
        typeof args.command === "string"
          ? args.command
          : typeof permissionDenied?.command === "string"
            ? permissionDenied.command
            : "<unknown command>";
      return {
        callId,
        toolCall: {
          type: "shell",
          args: { command },
          result: nestedToolResult(call.result, (value) => ({
            stdout: typeof value.stdout === "string" ? value.stdout : "",
            stderr: typeof value.stderr === "string" ? value.stderr : "",
            exitCode: typeof value.exitCode === "number" ? value.exitCode : 0,
            signal: typeof value.signal === "string" ? value.signal : "",
            executionTime: typeof value.executionTime === "number" ? value.executionTime : 0,
          })),
        } as unknown as ToolCall,
      };
    }
    case "lsToolCall":
      return {
        callId,
        toolCall: {
          type: "ls",
          args: { path: typeof args.path === "string" ? args.path : "" },
          result: nestedToolResult(call.result, (value) => ({
            directoryTreeRoot: nestedLsDirectory(value.directoryTreeRoot),
          })),
        } as unknown as ToolCall,
      };
    case "readLintsToolCall":
      return {
        callId,
        toolCall: {
          type: "readLints",
          args: {
            paths: nestedArray(args.paths).filter(
              (path): path is string => typeof path === "string",
            ),
          },
          result: nestedToolResult(call.result, (value) => ({
            fileDiagnostics: nestedArray(value.fileDiagnostics).map((rawFile) => {
              const file = unknownRecord(rawFile);
              return {
                path: typeof file?.path === "string" ? file.path : "",
                diagnostics: nestedArray(file?.diagnostics).flatMap((rawDiagnostic) => {
                  const diagnostic = unknownRecord(rawDiagnostic);
                  return diagnostic === undefined
                    ? []
                    : [
                        {
                          ...diagnostic,
                          message: typeof diagnostic.message === "string" ? diagnostic.message : "",
                        },
                      ];
                }),
              };
            }),
            totalFiles: typeof value.totalFiles === "number" ? value.totalFiles : 0,
            totalDiagnostics:
              typeof value.totalDiagnostics === "number" ? value.totalDiagnostics : 0,
          })),
        } as unknown as ToolCall,
      };
    case "mcpToolCall":
      return {
        callId,
        toolCall: {
          type: "mcp",
          args,
          result: nestedToolResult(call.result, (value) => ({
            content: nestedArray(value.content).flatMap((rawPart) => {
              const part = unknownRecord(rawPart);
              return part === undefined ? [] : [part];
            }),
            isError: value.isError === true,
          })),
        } as unknown as ToolCall,
      };
    default: {
      if (isCursorWebTool(wrapperName)) {
        return { callId, toolCall: cursorWebToolCall(wrapperName, call) };
      }
      const type = wrapperName.slice(0, -"ToolCall".length);
      return {
        callId,
        toolCall: {
          type,
          args,
          result: nestedToolResult(call.result),
        } as unknown as ToolCall,
      };
    }
  }
}

function toolCallsFromConversationSteps(
  steps: ReadonlyArray<unknown>,
): ReadonlyArray<{ readonly callId: string | undefined; readonly toolCall: CursorToolCall }> {
  return steps.flatMap((step) => {
    const record = unknownRecord(step);
    if (record?.type === "toolCall") {
      const message = unknownRecord(record.message);
      return typeof message?.type === "string"
        ? [
            {
              callId: typeof record.callId === "string" ? record.callId : undefined,
              toolCall: message as ToolCall,
            },
          ]
        : [];
    }
    const envelope = unknownRecord(record?.toolCall);
    const nested = envelope === undefined ? undefined : nestedToolCallFromEnvelope(envelope);
    return nested === undefined ? [] : [nested];
  });
}

function textFromAgentMessage(message: AgentMessage): string {
  const value = message.message;
  if (typeof value === "string") {
    return value;
  }
  const direct =
    nestedString(value, ["text"]) ??
    nestedString(value, ["message", "text"]) ??
    nestedString(value, ["userMessage", "text"]) ??
    nestedString(value, ["assistantMessage", "text"]);
  if (direct !== undefined) {
    return direct;
  }
  const content = unknownRecord(value)?.content;
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .flatMap((part) => {
      const text = unknownRecord(part)?.text;
      return typeof text === "string" ? [text] : [];
    })
    .join("");
}

interface CursorProjectionTarget {
  readonly threadId: ThreadId;
  readonly runId: ProviderAdapter.ProviderAdapterTurnInput["runId"] | null;
  readonly rootNodeId: OrchestrationV2ExecutionNode["rootNodeId"];
  readonly parentNodeId: OrchestrationV2ExecutionNode["id"];
  readonly providerThreadId: OrchestrationV2ProviderThread["id"] | null;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"] | null;
  readonly images: CursorGeneratedImages<ActiveCursorTextSegment>;
}

// Cursor results can omit output; retain more streamed fallback than the persisted tail.
const MAX_CURSOR_STREAMED_OUTPUT_CHARS = 256 * 1024;

function streamedOutputTail(output: string): string {
  const start = Math.max(0, output.length - MAX_CURSOR_STREAMED_OUTPUT_CHARS);
  return output.slice(splitsSurrogatePair(output, start) ? start + 1 : start);
}
// After a turn ends, a retryable stream error can make Cursor's SDK resume from
// an older checkpoint inside the same run. When those resumes save nothing, it
// ends with either retry limit even though the answer was already delivered.
const CURSOR_POST_TURN_RETRY_ERRORS = new Set([
  "Agent turn stopped after repeated resume attempts made no progress",
  "Connection failed repeatedly",
]);

interface ActiveCursorToolCall {
  readonly callId: string;
  toolCall: CursorToolCall;
  readonly target: CursorProjectionTarget;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  streamedOutput: string;
}

interface ActiveCursorSubagent {
  task: OrchestrationV2Subagent;
  toolCall: Extract<ToolCall, { readonly type: "task" }>;
  readonly callId: string;
  readonly childThreadId: ThreadId;
  readonly childRootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  readonly turnItemOrdinal: number;
  nextChildOrdinal: number;
  resultProjected: boolean;
  // Nested tools and text Cursor streamed live; the completion transcript fills in only the rest.
  readonly liveToolCallIds: Set<string>;
  streamedAssistantText: string;
  readonly tools: Map<string, ActiveCursorToolCall>;
  readonly assistant: ActiveCursorTextStream;
  readonly reasoning: ActiveCursorTextStream;
  readonly images: CursorGeneratedImages<ActiveCursorTextSegment>;
}

interface ActiveCursorTextSegment {
  readonly nativeItemId: string;
  readonly startedAt: DateTime.Utc;
  readonly ordinal: number;
  text: string;
  // The running node and first text have been emitted.
  emitted: boolean;
  // Text changed since the last emission; a delayed flush is scheduled.
  dirty: boolean;
}

// A segment's first text and its completion emit at once; later chunks coalesce
// into one full-text snapshot per interval instead of one per token.
const CURSOR_TEXT_FLUSH_INTERVAL = "50 millis";

interface ActiveCursorTextStream {
  current: ActiveCursorTextSegment | null;
  nextSegment: number;
}

interface ActiveCursorTurn {
  readonly input: ProviderAdapter.ProviderAdapterTurnInput;
  readonly run: CursorAgentSdk.CursorAgentSdkRun;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly startedAt: DateTime.Utc;
  readonly completed: Deferred.Deferred<void, never>;
  readonly itemOrdinals: Map<string, number>;
  readonly tools: Map<string, ActiveCursorToolCall>;
  readonly subagents: Map<string, ActiveCursorSubagent>;
  readonly assistant: ActiveCursorTextStream;
  readonly images: CursorGeneratedImages<ActiveCursorTextSegment>;
  assistantReply: CursorTransportFailure;
  readonly reasoning: ActiveCursorTextStream;
  /** The user text this run sent, without T3's instructions; absent for /compress and resume. */
  readonly prompt: string | undefined;
  readonly message: string | SDKUserMessage;
  /** Digest of the T3 instructions this run delivers, recorded if Cursor keeps its prompt. */
  readonly instructions: string | undefined;
  readonly runtimeInstructions: string | undefined;
  /** Opens the failure of a compaction that a background shell kept off the selected model. */
  readonly keptModel: string | undefined;
  compacted: boolean;
  interrupted: boolean;
  finalized: boolean;
  /** The agent's latest turn ended and no new work has started since. */
  turnEnded: boolean;
  /** The open step's latest output is answer text, with no tool call after it. */
  stepAnswered: boolean;
  /** Steps completed since the agent finished its answer, that answer included. */
  answerPasses: number;
  /** T3 is cancelling the run because it kept repeating a finished answer. */
  repeatStopped: boolean;
  readonly session: CursorAgentSdk.CursorAgentSdkSession;
  readonly approvals: ReturnType<ReturnType<typeof makeCursorApprovals>["forTurn"]>;
  readonly usage: CursorRunUsage;
  /** The conversation's last measured size. */
  contextTokens: number | undefined;
  contextWindow: number | undefined;
  /** The compaction in progress, or the finished one still waiting for the size after it. */
  compaction: Extract<OrchestrationV2TurnItem, { type: "compaction" }> | undefined;
  /** The dropped connection Cursor is retrying. */
  reconnect:
    | { readonly startedAt: DateTime.Utc; readonly retry: OrchestrationV2ProviderRetry }
    | undefined;
  readonly goal: CursorRunGoal;
  /** A `/goal` control T3 answered itself, without starting the agent. */
  readonly local: boolean;
  /** False for a local control that left Cursor's store unchanged, so it has no run there. */
  readonly recorded: boolean;
}

// When the stream drops before turn-ended, Cursor's SDK resumes the finished turn from its
// checkpoint, and each resume that saves one resets the SDK's own retry limit. One resume may
// still deliver turn-ended; a second means the run is looping. Stop hooks and background
// subagents only continue a run after turn-ended, so they never count as passes.
const MAX_CURSOR_ANSWER_PASSES = 2;

/** Tracks passes over a finished answer; true once an update starts one pass too many. */
function startsRepeatedCursorAnswer(
  context: ActiveCursorTurn,
  update: CursorAgentSdk.CursorAgentSdkUpdate,
): boolean {
  switch (update.type) {
    case "step-started":
      context.stepAnswered = false;
      return context.answerPasses >= MAX_CURSOR_ANSWER_PASSES;
    case "text-delta":
      context.stepAnswered = true;
      return false;
    case "step-completed":
      if (context.stepAnswered || context.answerPasses > 0) context.answerPasses += 1;
      return false;
    // The only sign of tool calls the SDK leaves out, such as tool lookups and waits.
    case "tool-requests-listed":
      if (update.callCount > 0) {
        context.stepAnswered = false;
        context.answerPasses = 0;
      }
      return false;
    case "turn-ended":
    case "user-message-appended":
    case "partial-tool-call":
    case "tool-call-started":
    case "tool-call-delta":
    case "tool-call-completed":
    case "summary-started":
    case "summary-completed":
      context.stepAnswered = false;
      context.answerPasses = 0;
      return false;
    default:
      return false;
  }
}

const BACKGROUND_SHELL_DETAIL_COMMAND_MAX_LENGTH = 200;

function cursorBackgroundShellDetail(exit: {
  readonly command: string;
  readonly exitCode: number | undefined;
  readonly outputPath: string | undefined;
}): string {
  const codePoints = [...exit.command];
  const command =
    codePoints.length > BACKGROUND_SHELL_DETAIL_COMMAND_MAX_LENGTH
      ? `${codePoints.slice(0, BACKGROUND_SHELL_DETAIL_COMMAND_MAX_LENGTH).join("")}...`
      : exit.command;
  const exitCode = exit.exitCode === undefined ? "" : ` (exit ${exit.exitCode})`;
  const header = `Background command completed${exitCode}: ${command}`;
  return exit.outputPath === undefined ? header : `${header}\n\nOutput: ${exit.outputPath}`;
}

const isCompressCommand = (message: ProviderAdapter.ProviderAdapterTurnMessage) =>
  message.text.trim() === "/compress" && message.attachments.length === 0;

interface CursorLiveAgent {
  readonly nativeThreadId: string;
  readonly storeCwd: string;
  readonly session: CursorAgentSdk.CursorAgentSdkSession;
  /** The workspace variables its worker started with. */
  readonly environment: NonNullable<ProviderAdapter.ProviderAdapterRuntimePolicy["environment"]>;
  readonly policy: CursorRuntimeAgentPolicy;
  /** Whether the SDK opened it with only a captain's tools. */
  readonly captain: boolean;
  /** The SDK's own model for this agent: from opening it, then from each send. */
  readonly modelSelection: ModelSelection;
}

export interface CursorAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly environment: NodeJS.ProcessEnv;
  readonly readEnabledPlugins?: Effect.Effect<ReadonlyArray<CursorEnabledPlugin>>;
  /** The read behind the Limits page. Only a turn stopped by a usage limit runs it. */
  readonly readUsageLimits?: Effect.Effect<ServerProviderUsageLimits>;
  readonly getModels?: () => ReadonlyArray<ServerProviderModel>;
  readonly getSdkModels?: () => ReadonlyArray<SDKModel>;
}

export const makeCursorAdapter = Effect.fn("makeCursorAdapter")(function* (
  options: CursorAdapterOptions,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const runner = yield* CursorAgentSdk.CursorAgentSdkRunner;
  const platform = yield* HostProcess.Platform;
  const host = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const adapterOptions = options;
  const apiKey = adapterOptions.environment.CURSOR_API_KEY?.trim() || undefined;
  // Runs whose goal a steering restart or a server restart cut off. Their next attempt keeps
  // pursuing it, also when a mode change moved that attempt to a new session.
  const restartedGoalRuns = new Set<ProviderAdapter.ProviderAdapterTurnInput["runId"]>();

  return ProviderAdapter.ProviderAdapter.of({
    instanceId: adapterOptions.instanceId,
    driver: CursorAgentSdk.CURSOR_PROVIDER,
    getCapabilities: Effect.fn("CursorAdapter.getCapabilities")(function () {
      return Effect.succeed(CursorProviderCapabilities);
    }),
    planSelectionTransition: Effect.fn("CursorAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("CursorAdapter.openSession")(
      function* (input: ProviderAdapter.ProviderAdapterOpenSessionInput) {
        const sessionScope = yield* Effect.scope;
        const createdAt = yield* DateTime.now;
        const session = providerSession({
          providerSessionId: input.providerSessionId,
          providerInstanceId: adapterOptions.instanceId,
          cwd: input.runtimePolicy.cwd,
          model: input.modelSelection.model,
          now: createdAt,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const liveAgent = yield* Ref.make<CursorLiveAgent | null>(null);
        const told = new CursorDeliveredInstructions();
        // Servers the team MCP policy rejected, left out of later turns so they skip the failed start.
        const blockedMcpServers = yield* Ref.make<ReadonlySet<string>>(new Set());
        // Cursor drops a run cancelled before its first checkpoint, so the next message carries its prompt.
        const interruptedPrompt = yield* Ref.make<{
          readonly agent: string;
          readonly runId: string;
          readonly text: string;
          readonly message: string | SDKUserMessage;
          readonly instructions: string | undefined;
          readonly runtimeInstructions: string | undefined;
        } | null>(null);
        // The latest prompt that carried a `/goal` request. When Cursor drops it, only a resume
        // or another attempt of the same run sends it again; a later message must not start it.
        let goalRequest:
          | {
              readonly nativeRunId: string;
              readonly runId: ProviderAdapter.ProviderAdapterTurnInput["runId"];
              readonly pursue: boolean;
              /** An earlier dropped request that prompt carried, which later messages still get. */
              readonly carried: string | undefined;
            }
          | undefined;
        // A native resume's own run may stop before it checkpoints; the request is still in history.
        const resumedAgent = yield* Ref.make<string | null>(null);
        const warnedUnsupportedSandbox = yield* Ref.make(false);
        const activeTurn = yield* Ref.make<ActiveCursorTurn | null>(null);
        // Background shells the agent left running, by the shell id Cursor gave it.
        const backgroundShells = new Map<
          string,
          {
            readonly providerThreadId: OrchestrationV2ProviderThread["id"];
            readonly runId: ProviderAdapter.ProviderAdapterTurnInput["runId"];
            readonly pid: number | undefined;
            readonly command: string;
            readonly stop: () => void;
            awaited: boolean;
            needsUserAction: boolean;
            stopping: boolean;
          }
        >();
        // Runs a Stop ended; a shell they started that is reported only afterwards is stopped too.
        const stoppedRuns = new Set<ProviderAdapter.ProviderAdapterTurnInput["runId"]>();
        let latestRunId: ProviderAdapter.ProviderAdapterTurnInput["runId"] | undefined;
        // A Stop or rollback bumps this, which drops wakes still queued behind another run.
        let wakeGeneration = 0;
        const shellWakes = new Set<MessageId>();
        const publishedProviderThread = yield* Ref.make<OrchestrationV2ProviderThread | null>(null);
        const planIds = yield* Ref.make(new Map<string, OrchestrationV2PlanArtifact["id"]>());

        const emitProviderEvent = (event: ProviderAdapter.ProviderAdapterEvent) =>
          Queue.offer(events, event).pipe(Effect.asVoid);
        const approvals = makeCursorApprovals({
          idAllocator,
          providerSessionId: input.providerSessionId,
          emit: emitProviderEvent,
        });

        const withBackgroundShells = (
          providerThread: OrchestrationV2ProviderThread,
        ): OrchestrationV2ProviderThread => ({
          ...providerThread,
          pendingBackgroundTasks: [...backgroundShells].flatMap(([taskId, shell]) =>
            shell.providerThreadId === providerThread.id
              ? [
                  {
                    taskId,
                    kind: "command" as const,
                    command: shell.command,
                    ...(shell.command.trim().length === 0
                      ? {}
                      : { description: shell.command.trim() }),
                    ...(shell.awaited ? { awaited: true as const } : {}),
                    ...(shell.needsUserAction ? { needsUserAction: true as const } : {}),
                  },
                ]
              : [],
          ),
        });

        let startupPhase: string | undefined;
        // `launch` describes the next turn, so an open turn (one being stopped too) never shows it.
        const nextTurnLaunches = () => {
          const live = Ref.getUnsafe(liveAgent);
          return (
            Ref.getUnsafe(activeTurn) === null &&
            (live === null || live.session.isAlive?.() === false)
          );
        };
        const emitStartupPhase = Effect.fn("CursorAdapter.emitStartupPhase")(function* (
          requested: string | undefined,
        ) {
          const phase = requested ?? (nextTurnLaunches() ? "launch" : undefined);
          if (phase === startupPhase) return;
          startupPhase = phase;
          yield* emitProviderEvent({
            type: "provider_session.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            providerSession: {
              ...session,
              ...(phase === undefined ? {} : { startupPhase: phase }),
              updatedAt: yield* DateTime.now,
            },
          });
        });
        const reportAgentGone = Effect.suspend(() =>
          startupPhase === undefined ? emitStartupPhase(undefined) : Effect.void,
        );

        const emitProviderThread = Effect.fn("CursorAdapter.emitProviderThread")(function* (
          providerThread: OrchestrationV2ProviderThread,
          sessionScoped = false,
        ) {
          const listed = withBackgroundShells(told.save(providerThread));
          yield* Ref.set(publishedProviderThread, listed);
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            providerThread: listed,
            ...(sessionScoped ? { sessionScoped: true } : {}),
          });
        });

        // Every reset of delivered instructions comes here. `emitProviderThread` saves it on each
        // later snapshot. Pass `openTurn` to save it now, in case the server stops mid-turn.
        const forgetInstructions = Effect.fnUntraced(function* (
          agent: string,
          openTurn?: ActiveCursorTurn,
        ) {
          told.forget(agent);
          // A stopped prompt may hold only the sections added to those now lost.
          yield* Ref.update(interruptedPrompt, (current) =>
            current?.agent === agent ? { ...current, instructions: undefined } : current,
          );
          if (openTurn === undefined) return;
          yield* emitProviderThread({
            ...openTurn.input.providerThread,
            providerSessionId: session.id,
            status: "active",
            goal: openTurn.goal.shown,
            updatedAt: yield* DateTime.now,
          });
        });

        const publishBackgroundShells = Effect.fn("CursorAdapter.publishBackgroundShells")(
          function* (providerThreadId: OrchestrationV2ProviderThread["id"]) {
            const published = yield* Ref.get(publishedProviderThread);
            if (published?.id !== providerThreadId) return;
            const turn = yield* Ref.get(activeTurn);
            // No run reads this stream between turns, so the session stores the snapshot itself.
            yield* emitProviderThread(
              { ...published, updatedAt: yield* DateTime.now },
              turn === null || turn.finalized,
            );
          },
        );

        const onBackgroundShell = Effect.fn("CursorAdapter.onBackgroundShell")(function* (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
          shell: CursorAgentSdk.CursorBackgroundShellEvent,
        ) {
          const providerThreadId = turnInput.providerThread.id;
          if (shell.type === "started") {
            if (stoppedRuns.has(turnInput.runId)) return shell.stop();
            const started = {
              providerThreadId,
              runId: turnInput.runId,
              pid: shell.pid,
              command: shell.command,
              stop: () => {
                started.stopping = true;
                shell.stop();
              },
              awaited: false,
              needsUserAction: false,
              stopping: false,
            };
            backgroundShells.set(shell.id, started);
            return yield* publishBackgroundShells(providerThreadId);
          }
          if (shell.type === "lost") {
            const lostIds = new Set(shell.ids);
            const tasks = (
              withBackgroundShells(turnInput.providerThread).pendingBackgroundTasks ?? []
            ).flatMap((task) => {
              const started = backgroundShells.get(task.taskId);
              return lostIds.has(task.taskId) && started !== undefined && !started.stopping
                ? [{ ...task, runId: started.runId }]
                : [];
            });
            for (const id of lostIds) backgroundShells.delete(id);
            // The server wakes the thread for awaited work and notes the rest for its next turn.
            if (tasks.length > 0) {
              yield* emitProviderEvent({
                type: "background_work.lost",
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                threadId: turnInput.threadId,
                providerThreadId,
                tasks,
              });
            }
            return yield* publishBackgroundShells(providerThreadId);
          }
          const started = backgroundShells.get(shell.id);
          if (started === undefined) return;
          backgroundShells.delete(shell.id);
          yield* publishBackgroundShells(providerThreadId);
          // Nobody waits to hear about a shell the agent or a Stop killed.
          if (shell.stopped) return;
          // The run that started it is still working, so the agent can read the result itself.
          const turn = yield* Ref.get(activeTurn);
          if (
            turn !== null &&
            !turn.finalized &&
            !turn.turnEnded &&
            turn.input.runId === started.runId
          ) {
            return;
          }
          if (started.awaited && turn !== null) turn.goal.wakeQueued = true;
          const generation = wakeGeneration;
          const messageId = yield* idAllocator.allocate
            .message({ threadId: turnInput.threadId, ordinal: turnInput.runOrdinal })
            .pipe(Effect.orElseSucceed(() => undefined));
          if (messageId !== undefined) shellWakes.add(messageId);
          yield* continuationRequests.offer({
            threadId: turnInput.threadId,
            ...(messageId === undefined ? {} : { messageId }),
            providerThreadId,
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            dispatchIfCurrent: (dispatch) =>
              generation === wakeGeneration ? Effect.asSome(dispatch) : Effect.succeedNone,
            // Cursor starts a new run from this text, so nothing is buffered.
            delivery: "message_text",
            detail: cursorBackgroundShellDetail(shell),
            notification: {
              ...backgroundWorkNotification([
                {
                  kind: "command",
                  label: shell.command,
                  outcome:
                    shell.exitCode === 0
                      ? "completed"
                      : shell.exitCode === undefined
                        ? "unknown"
                        : "failed",
                  exitCode: shell.exitCode,
                },
              ]),
              detail: shell.command,
            },
          });
        });

        const stopBackgroundShells = (providerThreadId?: OrchestrationV2ProviderThread["id"]) =>
          Effect.sync(() => {
            wakeGeneration += 1;
            for (const shell of backgroundShells.values()) {
              if (providerThreadId === undefined || shell.providerThreadId === providerThreadId) {
                shell.stop();
              }
            }
          });

        const resolveItemOrdinal = (context: ActiveCursorTurn, nativeItemId: string) =>
          Effect.sync(() => {
            const existing = context.itemOrdinals.get(nativeItemId);
            if (existing !== undefined) {
              return existing;
            }
            const ordinal = context.input.providerTurnOrdinal * 100 + context.itemOrdinals.size + 1;
            context.itemOrdinals.set(nativeItemId, ordinal);
            return ordinal;
          });

        const emitNotice = Effect.fnUntraced(function* (context: ActiveCursorTurn, text: string) {
          const nativeItemId = `notice:${context.run.runId}:${context.itemOrdinals.size}`;
          const now = yield* DateTime.now;
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            turnItem: {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                nativeItemId,
              }),
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId: context.input.rootNodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: {
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                nativeId: nativeItemId,
                strength: "weak",
              },
              parentItemId: null,
              ordinal: yield* resolveItemOrdinal(context, nativeItemId),
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              level: "warning",
              message: text,
            },
          });
        });

        const resolvePlanId = Effect.fnUntraced(function* (
          context: ActiveCursorTurn,
          nativeItemId: string,
        ) {
          const existing = (yield* Ref.get(planIds)).get(nativeItemId);
          if (existing !== undefined) {
            return existing;
          }
          const planId = yield* idAllocator.allocate.plan({
            threadId: context.input.threadId,
            runId: context.input.runId,
            driver: CursorAgentSdk.CURSOR_PROVIDER,
          });
          yield* Ref.update(planIds, (current) => {
            const updated = new Map(current);
            updated.set(nativeItemId, planId);
            return updated;
          });
          return planId;
        });

        const parentTarget = (context: ActiveCursorTurn): CursorProjectionTarget => ({
          threadId: context.input.threadId,
          runId: context.input.runId,
          rootNodeId: context.input.rootNodeId,
          parentNodeId: context.input.rootNodeId,
          providerThreadId: context.input.providerThread.id,
          providerTurnId: context.providerTurnId,
          images: context.images,
        });

        const childProjectionTarget = (subagent: ActiveCursorSubagent): CursorProjectionTarget => ({
          threadId: subagent.childThreadId,
          runId: null,
          rootNodeId: subagent.childRootNodeId,
          parentNodeId: subagent.childRootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          images: subagent.images,
        });

        const emitAssistant = Effect.fnUntraced(function* (
          target: CursorProjectionTarget,
          segment: ActiveCursorTextSegment | null,
          completed: boolean,
        ) {
          if (segment === null || segment.text.length === 0) {
            return;
          }
          // The node carries no text, so it changes only when the segment opens and completes.
          const emitsNode = completed || !segment.emitted;
          segment.emitted = true;
          segment.dirty = false;
          // Chunks appended while this yields mark the segment dirty for the next flush or close.
          const text = segment.text;
          const now = yield* DateTime.now;
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId: segment.nativeItemId,
          });
          const messageId = idAllocator.derive.messageFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId: segment.nativeItemId,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId: segment.nativeItemId,
          });
          const nativeItemRef = {
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeId: segment.nativeItemId,
            strength: "weak" as const,
          };
          if (emitsNode) {
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              node: {
                id: nodeId,
                threadId: target.threadId,
                runId: target.runId,
                parentNodeId: target.parentNodeId,
                rootNodeId: target.rootNodeId,
                kind: "assistant_message",
                status: completed ? "completed" : "running",
                countsForRun: false,
                providerThreadId: target.providerThreadId,
                providerTurnId: target.providerTurnId,
                nativeItemRef,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: segment.startedAt,
                completedAt: completed ? now : null,
              },
            });
          }
          yield* emitProviderEvent({
            type: "message.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            message: {
              createdBy: "agent",
              creationSource: "provider",
              id: messageId,
              threadId: target.threadId,
              runId: target.runId,
              nodeId,
              role: "assistant",
              text,
              attachments: [],
              streaming: !completed,
              createdAt: segment.startedAt,
              updatedAt: now,
            },
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            turnItem: {
              id: turnItemId,
              threadId: target.threadId,
              runId: target.runId,
              nodeId,
              providerThreadId: target.providerThreadId,
              providerTurnId: target.providerTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal: segment.ordinal,
              status: completed ? "completed" : "running",
              title: null,
              startedAt: segment.startedAt,
              completedAt: completed ? now : null,
              updatedAt: now,
              type: "assistant_message",
              messageId,
              text,
              streaming: !completed,
            },
          });
        });

        const emitReasoning = Effect.fnUntraced(function* (
          target: CursorProjectionTarget,
          segment: ActiveCursorTextSegment | null,
          completed: boolean,
        ) {
          if (segment === null || segment.text.length === 0) {
            return;
          }
          // The node carries no text, so it changes only when the segment opens and completes.
          const emitsNode = completed || !segment.emitted;
          segment.emitted = true;
          segment.dirty = false;
          // Chunks appended while this yields mark the segment dirty for the next flush or close.
          const text = segment.text;
          const now = yield* DateTime.now;
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId: segment.nativeItemId,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId: segment.nativeItemId,
          });
          const nativeItemRef = {
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeId: segment.nativeItemId,
            strength: "weak" as const,
          };
          if (emitsNode) {
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              node: {
                id: nodeId,
                threadId: target.threadId,
                runId: target.runId,
                parentNodeId: target.parentNodeId,
                rootNodeId: target.rootNodeId,
                kind: "reasoning",
                status: completed ? "completed" : "running",
                countsForRun: false,
                providerThreadId: target.providerThreadId,
                providerTurnId: target.providerTurnId,
                nativeItemRef,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: segment.startedAt,
                completedAt: completed ? now : null,
              },
            });
          }
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            turnItem: {
              id: turnItemId,
              threadId: target.threadId,
              runId: target.runId,
              nodeId,
              providerThreadId: target.providerThreadId,
              providerTurnId: target.providerTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal: segment.ordinal,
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

        const textEmissionPermit = yield* Semaphore.make(1);
        const writeTextSegment = (
          target: CursorProjectionTarget,
          kind: "assistant" | "reasoning",
          segment: ActiveCursorTextSegment,
          completed: boolean,
        ) =>
          kind === "assistant"
            ? emitAssistant(target, segment, completed)
            : emitReasoning(target, segment, completed);

        /**
         * Publishes a text change. A pending flush emits only while its segment is
         * still current and dirty; the permit keeps it from landing after the close.
         */
        const publishTextSegment = Effect.fnUntraced(function* (
          target: CursorProjectionTarget,
          stream: ActiveCursorTextStream,
          kind: "assistant" | "reasoning",
        ) {
          const segment = stream.current;
          if (segment === null || segment.dirty) return;
          if (!segment.emitted) {
            return yield* textEmissionPermit.withPermit(
              writeTextSegment(target, kind, segment, false),
            );
          }
          segment.dirty = true;
          yield* textEmissionPermit
            .withPermit(
              Effect.suspend(() =>
                stream.current === segment && segment.dirty
                  ? writeTextSegment(target, kind, segment, false)
                  : Effect.void,
              ),
            )
            .pipe(Effect.delay(CURSOR_TEXT_FLUSH_INTERVAL), Effect.forkIn(sessionScope));
        });

        const closeTextSegment = (
          target: CursorProjectionTarget,
          stream: ActiveCursorTextStream,
          kind: "assistant" | "reasoning",
        ) =>
          textEmissionPermit.withPermit(
            Effect.suspend(() => {
              const segment = stream.current;
              if (segment === null) return Effect.void;
              stream.current = null;
              if (kind === "assistant") target.images.replied(segment);
              return writeTextSegment(target, kind, segment, true);
            }),
          );

        /** Adds generated images to the last reply. Returns them when they need a reply of their own. */
        const showGeneratedImages = Effect.fnUntraced(function* (target: CursorProjectionTarget) {
          const shown = target.images.take();
          if (shown?.reply === undefined) return shown?.text;
          shown.reply.text = shown.text;
          yield* emitAssistant(target, shown.reply, true);
          return undefined;
        });

        const appendTextSegment = Effect.fnUntraced(function* (input: {
          readonly context: ActiveCursorTurn;
          readonly stream: ActiveCursorTextStream;
          readonly kind: "assistant" | "reasoning";
          readonly text: string;
        }) {
          if (input.stream.current === null) {
            input.stream.nextSegment += 1;
            const nativeItemId = `${input.kind}:${input.context.run.runId}:${input.stream.nextSegment}`;
            input.stream.current = {
              nativeItemId,
              startedAt: yield* DateTime.now,
              ordinal: yield* resolveItemOrdinal(input.context, nativeItemId),
              text: "",
              emitted: false,
              dirty: false,
            };
          }
          input.stream.current.text += input.text;
        });

        const completeAssistant = (context: ActiveCursorTurn) =>
          closeTextSegment(parentTarget(context), context.assistant, "assistant");

        const completeReasoning = (context: ActiveCursorTurn) =>
          closeTextSegment(parentTarget(context), context.reasoning, "reasoning");

        const emitToolArtifacts = Effect.fnUntraced(function* (input: {
          readonly active: ActiveCursorToolCall;
          readonly completed: boolean;
          readonly unfinishedStatus?: "interrupted" | "failed" | "cancelled";
        }) {
          const { active } = input;
          const toolCall = active.toolCall;
          if (isCursorQuestionCall(toolCall)) return;
          const now = yield* DateTime.now;
          const failed = input.completed && cursorToolFailed(toolCall);
          const status = !input.completed
            ? "running"
            : (input.unfinishedStatus ?? (failed ? "failed" : "completed"));
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId: active.callId,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId: active.callId,
          });
          const nativeItemRef = {
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeId: active.callId,
            strength: "strong" as const,
          };
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: active.target.threadId,
            runId: active.target.runId,
            parentNodeId: active.target.parentNodeId,
            rootNodeId: active.target.rootNodeId,
            kind: "tool_call",
            status,
            countsForRun: false,
            providerThreadId: active.target.providerThreadId,
            providerTurnId: active.target.providerTurnId,
            nativeItemRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: active.startedAt,
            completedAt: input.completed ? now : null,
          };
          const base = {
            id: turnItemId,
            threadId: active.target.threadId,
            runId: active.target.runId,
            nodeId,
            providerThreadId: active.target.providerThreadId,
            providerTurnId: active.target.providerTurnId,
            nativeItemRef,
            parentItemId: null,
            ordinal: active.ordinal,
            status,
            title: null,
            startedAt: active.startedAt,
            completedAt: input.completed ? now : null,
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
          const outputText =
            cursorToolOutputText(toolCall) || streamedOutputTail(active.streamedOutput);
          let turnItem: OrchestrationV2TurnItem;
          switch (toolCall.type) {
            case "shell":
              turnItem = {
                ...base,
                type: "command_execution",
                input: toolCall.args.command,
                ...(outputText.length === 0 ? {} : { output: outputText }),
                ...(toolCall.result?.status === "success"
                  ? { exitCode: toolCall.result.value.exitCode }
                  : {}),
              };
              break;
            case "write":
            case "delete":
            case "edit":
              turnItem = {
                ...base,
                type: "file_change",
                fileName: cursorToolFileName(toolCall),
                ...(toolCall.type === "edit" || toolCall.type === "delete"
                  ? { operation: toolCall.type }
                  : {}),
                ...(toolCall.type === "edit" &&
                toolCall.result?.status === "success" &&
                toolCall.result.value.linesAdded !== undefined
                  ? { additions: toolCall.result.value.linesAdded }
                  : {}),
                ...(toolCall.type === "edit" &&
                toolCall.result?.status === "success" &&
                toolCall.result.value.linesRemoved !== undefined
                  ? { deletions: toolCall.result.value.linesRemoved }
                  : {}),
                ...(toolCall.type === "edit" &&
                toolCall.result?.status === "success" &&
                toolCall.result.value.diffString !== undefined
                  ? { diffStr: toolCall.result.value.diffString }
                  : toolCall.result?.status === "error" && outputText.trim().length > 0
                    ? { diffStr: outputText }
                    : {}),
                ...(toolCall.type === "write" ? { newStr: toolCall.args.fileText } : {}),
              };
              break;
            case "generateImage": {
              if (status === "completed") active.target.images.record(toolCall);
              // Steps saved for a subagent also carry the image bytes, so keep only the path.
              const output = failed ? outputText : cursorGeneratedImagePath(toolCall);
              turnItem = {
                ...base,
                title: "Generate image",
                type: "dynamic_tool",
                toolName: toolCall.type,
                input: toolCall.args,
                ...(output ? { output } : {}),
              };
              break;
            }
            case "read": {
              const viewedImagePath =
                status === "completed" && toolCall.result?.status === "success"
                  ? viewedImagePreviewPath(toolCall.args.path)
                  : undefined;
              turnItem = {
                ...base,
                title: formatReadToolLabel(toolCall.args.path ?? ""),
                type: "dynamic_tool",
                toolName: "Read",
                ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
                input: toolCall.args,
                ...(cursorToolOutput(toolCall) === undefined
                  ? {}
                  : { output: cursorToolOutput(toolCall) }),
              };
              break;
            }
            case "glob":
            case "grep":
            case "ls":
            case "readLints":
            case "semSearch": {
              const pattern = cursorToolSearchPattern(toolCall);
              const searchPath =
                toolCall.type === "grep"
                  ? toolCall.args.path
                  : toolCall.type === "glob"
                    ? toolCall.args.targetDirectory
                    : toolCall.type === "semSearch"
                      ? toolCall.args.targetDirectories?.join(", ")
                      : pattern;
              const results =
                toolCall.result?.status === "error" && outputText.trim().length > 0
                  ? [{ fileName: searchPath?.trim() || ".", preview: outputText }]
                  : cursorToolSearchResults(toolCall, path);
              turnItem = {
                ...base,
                title:
                  formatSearchToolLabel({
                    input: toolCall.args,
                    ...(pattern === undefined ? {} : { pattern }),
                  }) ?? null,
                type: "file_search",
                ...(pattern === undefined ? {} : { pattern }),
                ...(results.length === 0 ? {} : { results: [...results] }),
              };
              break;
            }
            case "webSearch":
            case "webFetch":
              turnItem = { ...base, ...cursorWebSearchItem(toolCall) };
              break;
            default:
              turnItem = {
                ...base,
                type: "dynamic_tool",
                ...(toolCall.type === "mcp"
                  ? mcpToolPresentation({
                      serverName: toolCall.args.providerIdentifier,
                      toolName: toolCall.args.toolName,
                    })
                  : {}),
                toolName: cursorToolName(toolCall),
                input: toolCall.type === "mcp" ? (toolCall.args.args ?? {}) : toolCall.args,
                ...(cursorToolOutput(toolCall) === undefined
                  ? {}
                  : { output: cursorToolOutput(toolCall) }),
              };
          }
          yield* emitProviderEvent({
            type: "node.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            node,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            turnItem,
          });
        });

        const ensureToolStarted = Effect.fnUntraced(function* (
          context: ActiveCursorTurn,
          callId: string,
          toolCall: CursorToolCall,
        ) {
          const existing = context.tools.get(callId);
          if (existing !== undefined) {
            existing.toolCall = toolCall;
            return existing;
          }
          const startedAt = yield* DateTime.now;
          const active: ActiveCursorToolCall = {
            callId,
            toolCall,
            target: parentTarget(context),
            ordinal: yield* resolveItemOrdinal(context, callId),
            startedAt,
            streamedOutput: "",
          };
          context.tools.set(callId, active);
          yield* emitToolArtifacts({ active, completed: false });
          return active;
        });

        const emitPlanArtifacts = Effect.fnUntraced(function* (input: {
          readonly context: ActiveCursorTurn;
          readonly callId: string;
          readonly markdown: string;
          readonly completed: boolean;
          readonly failed: boolean;
        }) {
          const nativeItemId = `plan:${input.callId}`;
          const now = yield* DateTime.now;
          const planId = yield* resolvePlanId(input.context, nativeItemId);
          const ordinal = yield* resolveItemOrdinal(input.context, nativeItemId);
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId,
          });
          const status = input.failed ? "failed" : input.completed ? "completed" : "running";
          const nativeItemRef = {
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeId: input.callId,
            strength: "strong" as const,
          };
          const plan: OrchestrationV2PlanArtifact = {
            id: planId,
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            nodeId,
            kind: "proposed_plan",
            status: input.completed ? "active" : "draft",
            markdown: input.markdown,
          };
          yield* emitProviderEvent({
            type: "node.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            node: {
              id: nodeId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              parentNodeId: input.context.input.rootNodeId,
              rootNodeId: input.context.input.rootNodeId,
              kind: "plan",
              status,
              countsForRun: false,
              providerThreadId: input.context.input.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: input.context.startedAt,
              completedAt: input.completed ? now : null,
            },
          });
          yield* emitProviderEvent({
            type: "plan.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            plan,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            turnItem: {
              id: turnItemId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              nodeId,
              providerThreadId: input.context.input.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal,
              status,
              title: null,
              startedAt: input.context.startedAt,
              completedAt: input.completed ? now : null,
              updatedAt: now,
              type: "proposed_plan",
              planId,
              markdown: input.markdown,
              streaming: !input.completed,
            },
          });
        });

        const emitTodoArtifacts = Effect.fnUntraced(function* (input: {
          readonly context: ActiveCursorTurn;
          readonly callId: string;
          readonly toolCall: Extract<ToolCall, { readonly type: "updateTodos" }>;
          readonly completed: boolean;
          readonly failed: boolean;
        }) {
          const nativeItemId = `todos:${input.callId}`;
          const now = yield* DateTime.now;
          const planId = yield* resolvePlanId(input.context, nativeItemId);
          const ordinal = yield* resolveItemOrdinal(input.context, nativeItemId);
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId,
          });
          const status = input.failed ? "failed" : input.completed ? "completed" : "running";
          const steps = cursorTodoSteps(input.toolCall);
          const nativeItemRef = {
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeId: input.callId,
            strength: "strong" as const,
          };
          yield* emitProviderEvent({
            type: "node.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            node: {
              id: nodeId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              parentNodeId: input.context.input.rootNodeId,
              rootNodeId: input.context.input.rootNodeId,
              kind: "todo_list",
              status,
              countsForRun: false,
              providerThreadId: input.context.input.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: input.context.startedAt,
              completedAt: input.completed ? now : null,
            },
          });
          yield* emitProviderEvent({
            type: "plan.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            plan: {
              id: planId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              nodeId,
              kind: "todo_list",
              status: input.completed ? "active" : "draft",
              steps: [...steps],
            },
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            turnItem: {
              id: turnItemId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              nodeId,
              providerThreadId: input.context.input.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal,
              status,
              title: null,
              startedAt: input.context.startedAt,
              completedAt: input.completed ? now : null,
              updatedAt: now,
              type: "todo_list",
              planId,
              steps: [...steps],
            },
          });
        });

        const emitSubagent = Effect.fnUntraced(function* (input: {
          readonly context: ActiveCursorTurn;
          readonly callId: string;
          readonly toolCall: Extract<ToolCall, { readonly type: "task" }>;
          readonly completed: boolean;
          readonly status?: OrchestrationV2Subagent["status"];
        }) {
          const args = input.toolCall.args;
          const result =
            input.toolCall.result?.status === "success" ? input.toolCall.result.value : undefined;
          const existing = input.context.subagents.get(input.callId);
          if (
            existing !== undefined &&
            !isOrchestrationV2WorkActive(existing.task.status) &&
            !input.completed
          )
            return;
          const now = yield* DateTime.now;
          const status: OrchestrationV2Subagent["status"] =
            input.status ??
            (input.completed
              ? cursorToolFailed(input.toolCall)
                ? "failed"
                : "completed"
              : "running");
          const resultParts = [
            ...assistantTextsFromConversationSteps(result?.conversationSteps ?? []),
            ...(result?.resultSuffix === undefined ? [] : [result.resultSuffix]),
          ].filter((part) => part.trim().length > 0);
          const resultText = resultParts.join("\n");
          const nativeItemId = input.callId;
          const nodeId =
            existing?.task.id ??
            idAllocator.derive.nodeFromProviderItem({
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              nativeItemId,
            });
          const childRootNodeId =
            existing?.childRootNodeId ??
            idAllocator.derive.nodeFromProviderItem({
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              nativeItemId: `${nativeItemId}:child-root`,
            });
          const childThreadId =
            existing?.childThreadId ??
            idAllocator.derive.subagentThread({
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              nativeThreadId: `${input.context.run.runId}:task:${input.callId}`,
            });
          const task: OrchestrationV2Subagent = {
            ...(existing?.task ?? {
              id: nodeId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              parentNodeId: input.context.input.rootNodeId,
              origin: "provider_native" as const,
              createdBy: "agent" as const,
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              providerInstanceId: input.context.input.modelSelection.instanceId,
              providerThreadId: null,
              childThreadId,
              nativeTaskRef: {
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                nativeId: input.callId,
                strength: "strong" as const,
              },
              prompt: args.prompt,
              title: args.description,
              result: null,
              startedAt: now,
            }),
            model: args.model?.trim() || existing?.task.model || null,
            nativeTaskRef: {
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              nativeId: input.callId,
              strength: "strong" as const,
            },
            status,
            result: resultText.length === 0 ? (existing?.task.result ?? null) : resultText,
            completedAt: input.completed ? (existing?.task.completedAt ?? now) : null,
            updatedAt: now,
          };
          const subagent: ActiveCursorSubagent = {
            task,
            toolCall: input.toolCall,
            callId: input.callId,
            childThreadId,
            childRootNodeId,
            turnItemId:
              existing?.turnItemId ??
              idAllocator.derive.turnItemFromProviderItem({
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                nativeItemId,
              }),
            turnItemOrdinal:
              existing?.turnItemOrdinal ?? (yield* resolveItemOrdinal(input.context, nativeItemId)),
            nextChildOrdinal: existing?.nextChildOrdinal ?? 100,
            resultProjected: existing?.resultProjected ?? false,
            liveToolCallIds: existing?.liveToolCallIds ?? new Set(),
            streamedAssistantText: existing?.streamedAssistantText ?? "",
            tools: existing?.tools ?? new Map(),
            assistant: existing?.assistant ?? { current: null, nextSegment: 0 },
            reasoning: existing?.reasoning ?? { current: null, nextSegment: 0 },
            images: existing?.images ?? new CursorGeneratedImages(),
          };
          input.context.subagents.set(input.callId, subagent);

          if (existing === undefined) {
            yield* emitProviderEvent({
              type: "app_thread.created",
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              appThread: makeSubagentChildThread({
                parentThread: input.context.input.appThread,
                childThreadId,
                parentNodeId: nodeId,
                activeProviderThreadId: null,
                providerInstanceId: input.context.input.modelSelection.instanceId,
                modelSelection: input.context.input.modelSelection,
                title: subagentThreadTitle({
                  parentTitle: input.context.input.appThread.title,
                  title: args.description,
                  prompt: args.prompt,
                  ordinal: input.context.subagents.size,
                }),
                now,
                createdBy: "agent",
                creationSource: "provider",
              }),
            });
            const promptNativeId = `${nativeItemId}:prompt`;
            const promptArtifacts = makeSubagentConversationArtifacts({
              senderThreadId: input.context.input.threadId,
              messageId: idAllocator.derive.messageFromProviderItem({
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                nativeItemId: promptNativeId,
              }),
              turnItemId: idAllocator.derive.turnItemFromProviderItem({
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                nativeItemId: promptNativeId,
              }),
              threadId: childThreadId,
              rootNodeId: childRootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: {
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                nativeId: promptNativeId,
                strength: "weak",
              },
              role: "user",
              text: args.prompt,
              ordinal: 100,
              now,
            });
            yield* emitProviderEvent({
              type: "message.updated",
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              message: promptArtifacts.message,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              turnItem: promptArtifacts.turnItem,
            });
          }

          yield* emitProviderEvent({
            type: "node.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            node: {
              id: nodeId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              parentNodeId: input.context.input.rootNodeId,
              rootNodeId: input.context.input.rootNodeId,
              kind: "subagent",
              status,
              countsForRun: false,
              providerThreadId: input.context.input.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef: task.nativeTaskRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: task.startedAt,
              completedAt: task.completedAt,
            },
          });
          yield* emitProviderEvent({
            type: "node.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            node: {
              id: childRootNodeId,
              threadId: childThreadId,
              runId: null,
              parentNodeId: null,
              rootNodeId: childRootNodeId,
              kind: "root_turn",
              status,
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
          yield* emitProviderEvent({
            type: "subagent.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            subagent: task,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            turnItem: {
              id: subagent.turnItemId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              nodeId,
              providerThreadId: input.context.input.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef: task.nativeTaskRef,
              parentItemId: null,
              ordinal: subagent.turnItemOrdinal,
              status,
              title: task.title,
              startedAt: task.startedAt,
              completedAt: task.completedAt,
              updatedAt: now,
              type: "subagent",
              subagentId: task.id,
              origin: task.origin,
              driver: task.driver,
              providerInstanceId: task.providerInstanceId,
              childThreadId,
              prompt: task.prompt,
              result: task.result,
            },
          });

          if (input.completed && !subagent.resultProjected) {
            yield* completeSubagentReasoning(subagent);
            yield* completeSubagentAssistant(subagent);
            // A tool with neither a live completion nor a saved step has an unknown outcome.
            const unfinishedStatus =
              status === "interrupted" || status === "failed" || status === "cancelled"
                ? status
                : "interrupted";
            const savedTools = toolCallsFromConversationSteps(result?.conversationSteps ?? []);
            for (const tool of subagent.tools.values()) {
              const saved = savedTools.find(
                (nestedTool) =>
                  nestedTool.callId !== undefined &&
                  `${nativeItemId}:child-tool:${nestedTool.callId}` === tool.callId,
              );
              if (saved !== undefined) {
                tool.toolCall = saved.toolCall;
              }
              yield* emitToolArtifacts({
                active: tool,
                completed: true,
                ...(saved === undefined ? { unfinishedStatus } : {}),
              });
            }
            subagent.tools.clear();
            for (const [index, nestedTool] of savedTools.entries()) {
              if (
                nestedTool.callId !== undefined &&
                subagent.liveToolCallIds.has(nestedTool.callId)
              ) {
                continue;
              }
              // Ordinals get their own path so they cannot collide with a real Cursor call ID like "1".
              const callId = nestedTool.callId
                ? `${nativeItemId}:child-tool:${nestedTool.callId}`
                : `${nativeItemId}:saved-child-tool:${index + 1}`;
              const startedAt = task.startedAt ?? now;
              const active: ActiveCursorToolCall = {
                callId,
                toolCall: nestedTool.toolCall,
                target: childProjectionTarget(subagent),
                ordinal: ++subagent.nextChildOrdinal,
                startedAt,
                streamedOutput: "",
              };
              yield* emitToolArtifacts({ active, completed: true });
            }
            const savedResult = resultParts
              .filter((part) => !subagent.streamedAssistantText.includes(part.trim()))
              .join("\n");
            const unstreamedResult =
              savedResult.length > 0
                ? subagent.images.embedIn(savedResult)
                : ((yield* showGeneratedImages(childProjectionTarget(subagent))) ?? "");
            if (unstreamedResult.length > 0) {
              const resultNativeId = `${nativeItemId}:result`;
              const resultArtifacts = makeSubagentConversationArtifacts({
                messageId: idAllocator.derive.messageFromProviderItem({
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  nativeItemId: resultNativeId,
                }),
                turnItemId: idAllocator.derive.turnItemFromProviderItem({
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  nativeItemId: resultNativeId,
                }),
                threadId: childThreadId,
                rootNodeId: childRootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: {
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  nativeId: resultNativeId,
                  strength: "weak",
                },
                role: "assistant",
                text: unstreamedResult,
                ordinal: ++subagent.nextChildOrdinal,
                now,
              });
              yield* emitProviderEvent({
                type: "message.updated",
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                message: resultArtifacts.message,
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                turnItem: resultArtifacts.turnItem,
              });
            }
            subagent.resultProjected = true;
          }
        });

        const appendSubagentText = Effect.fnUntraced(function* (input: {
          readonly subagent: ActiveCursorSubagent;
          readonly stream: ActiveCursorTextStream;
          readonly kind: "assistant" | "reasoning";
          readonly text: string;
        }) {
          if (input.stream.current === null) {
            input.stream.nextSegment += 1;
            input.stream.current = {
              nativeItemId: `${input.subagent.callId}:${input.kind}:${input.stream.nextSegment}`,
              startedAt: yield* DateTime.now,
              ordinal: ++input.subagent.nextChildOrdinal,
              text: "",
              emitted: false,
              dirty: false,
            };
          }
          input.stream.current.text += input.text;
        });

        const completeSubagentAssistant = (subagent: ActiveCursorSubagent) =>
          closeTextSegment(childProjectionTarget(subagent), subagent.assistant, "assistant");

        const completeSubagentReasoning = (subagent: ActiveCursorSubagent) =>
          closeTextSegment(childProjectionTarget(subagent), subagent.reasoning, "reasoning");

        const handleTaskUpdate = Effect.fnUntraced(function* (
          context: ActiveCursorTurn,
          update: Extract<
            CursorAgentSdk.CursorAgentSdkUpdate,
            { readonly type: "tool-call-delta" }
          >,
        ) {
          const subagent = context.subagents.get(update.callId);
          if (subagent === undefined || !isOrchestrationV2WorkActive(subagent.task.status)) {
            return;
          }
          const taskUpdate = update.taskUpdate;
          switch (taskUpdate.type) {
            case "text-delta":
              subagent.streamedAssistantText += taskUpdate.text;
              yield* completeSubagentReasoning(subagent);
              yield* appendSubagentText({
                subagent,
                stream: subagent.assistant,
                kind: "assistant",
                text: taskUpdate.text,
              });
              yield* publishTextSegment(
                childProjectionTarget(subagent),
                subagent.assistant,
                "assistant",
              );
              return;
            case "thinking-delta":
              yield* completeSubagentAssistant(subagent);
              yield* appendSubagentText({
                subagent,
                stream: subagent.reasoning,
                kind: "reasoning",
                text: taskUpdate.text,
              });
              yield* publishTextSegment(
                childProjectionTarget(subagent),
                subagent.reasoning,
                "reasoning",
              );
              return;
            case "thinking-completed":
              yield* completeSubagentReasoning(subagent);
              return;
            case "step-completed":
              yield* completeSubagentAssistant(subagent);
              yield* completeSubagentReasoning(subagent);
              return;
            case "tool-call-started":
            case "partial-tool-call":
            case "tool-call-completed": {
              subagent.liveToolCallIds.add(taskUpdate.callId);
              yield* completeSubagentAssistant(subagent);
              yield* completeSubagentReasoning(subagent);
              const nestedCallId = `${subagent.callId}:child-tool:${taskUpdate.callId}`;
              const completed = taskUpdate.type === "tool-call-completed";
              let active = subagent.tools.get(nestedCallId);
              if (active === undefined) {
                active = {
                  callId: nestedCallId,
                  toolCall: taskUpdate.toolCall,
                  target: childProjectionTarget(subagent),
                  ordinal: ++subagent.nextChildOrdinal,
                  startedAt: yield* DateTime.now,
                  streamedOutput: "",
                };
                subagent.tools.set(nestedCallId, active);
                yield* emitToolArtifacts({ active, completed: false });
              }
              active.toolCall = taskUpdate.toolCall;
              if (taskUpdate.type !== "tool-call-started") {
                yield* emitToolArtifacts({ active, completed });
              }
              if (completed) {
                subagent.tools.delete(nestedCallId);
              }
              return;
            }
            default:
              return;
          }
        });

        const handleToolUpdate = Effect.fnUntraced(function* (
          context: ActiveCursorTurn,
          update: Extract<
            CursorAgentSdk.CursorAgentSdkUpdate,
            {
              readonly type: "tool-call-started" | "partial-tool-call" | "tool-call-completed";
            }
          >,
        ) {
          const completed = update.type === "tool-call-completed";
          const toolCall = update.toolCall;
          switch (toolCall.type) {
            case "createPlan":
              yield* emitPlanArtifacts({
                context,
                callId: update.callId,
                markdown: toolCall.args.plan,
                completed,
                failed: completed && cursorToolFailed(toolCall),
              });
              return;
            case "updateTodos":
              yield* emitTodoArtifacts({
                context,
                callId: update.callId,
                toolCall,
                completed,
                failed: completed && cursorToolFailed(toolCall),
              });
              return;
            case "task":
              if (update.type === "partial-tool-call") {
                return;
              }
              yield* emitSubagent({
                context,
                callId: update.callId,
                toolCall,
                completed,
              });
              return;
            default: {
              const active = yield* ensureToolStarted(context, update.callId, toolCall);
              active.toolCall = toolCall;
              if (update.type !== "tool-call-started") {
                yield* emitToolArtifacts({ active, completed });
              }
              if (completed) {
                context.tools.delete(update.callId);
              }
            }
          }
        });

        const shellOutputText = (event: Record<string, unknown>): string => {
          if (event.case !== "stdout" && event.case !== "stderr") return "";
          const value = event.value;
          if (typeof value !== "object" || value === null || !("data" in value)) return "";
          return typeof value.data === "string" ? value.data : "";
        };

        const stopRepeatingRun = Effect.fnUntraced(function* (context: ActiveCursorTurn) {
          context.repeatStopped = true;
          const details = {
            providerSessionId: input.providerSessionId,
            providerThreadId: context.input.providerThread.id,
            providerTurnId: context.providerTurnId,
          };
          yield* Effect.logWarning("orchestration-v2.cursor-run-repeated-answer", details);
          // Forked because the run's result queues behind the update being handled here.
          yield* context.run.cancel.pipe(
            Effect.andThen(Deferred.await(context.completed)),
            Effect.timeoutOption("10 seconds"),
            Effect.catch((cause) =>
              Effect.logWarning("orchestration-v2.cursor-repeated-answer-cancel-failed", {
                ...details,
                cause,
              }),
            ),
            // Does nothing when the cancelled run already settled the turn.
            Effect.andThen(
              Effect.suspend(() =>
                finalizeTurn({
                  context,
                  status: context.interrupted ? "interrupted" : "completed",
                }),
              ),
            ),
            Effect.forkIn(sessionScope, { startImmediately: true }),
          );
        });

        const readCheckpointUsage = (context: ActiveCursorTurn) =>
          (context.session.readContextUsage ?? Effect.undefined).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("orchestration-v2.cursor-context-usage-unavailable", {
                providerTurnId: context.providerTurnId,
                cause,
              }).pipe(Effect.as(undefined)),
            ),
          );

        const emitCompaction = Effect.fnUntraced(function* (
          context: ActiveCursorTurn,
          status: "running" | "completed" | "failed" | "interrupted" | "cancelled",
          afterTokenCount?: number,
        ) {
          const now = yield* DateTime.now;
          if (context.compaction === undefined) {
            const nativeItemId = `compaction:${context.run.runId}:${context.itemOrdinals.size}`;
            context.compaction = {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                nativeItemId,
              }),
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId: context.input.rootNodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: {
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                nativeId: nativeItemId,
                strength: "weak",
              },
              parentItemId: null,
              ordinal: yield* resolveItemOrdinal(context, nativeItemId),
              status: "running",
              title: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              type: "compaction",
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              ...(context.contextTokens === undefined
                ? {}
                : { beforeTokenCount: context.contextTokens }),
            };
          }
          const item = context.compaction;
          const updated = {
            ...item,
            status,
            completedAt: status === "running" ? null : (item.completedAt ?? now),
            updatedAt: now,
            ...(afterTokenCount === undefined ? {} : { afterTokenCount }),
          };
          context.compaction =
            status === "running" || (status === "completed" && afterTokenCount === undefined)
              ? updated
              : undefined;
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            turnItem: updated,
          });
        });

        const publishContextUsage = Effect.fnUntraced(function* (
          context: ActiveCursorTurn,
          usage: Extract<InteractionUpdate, { type: "model-call-completed" }>["usage"],
        ) {
          // Cursor counts the latest call's prompt plus its answer.
          const usedTokens = usage.inputTokens + usage.outputTokens;
          context.contextTokens = usedTokens;
          if (context.compaction?.status === "completed") {
            yield* emitCompaction(context, "completed", usedTokens);
          }
          // Models without a context option learn their window from the first checkpoint.
          context.contextWindow ??= (yield* readCheckpointUsage(context))?.maxTokens;
          if (context.finalized) return;
          yield* emitProviderEvent({
            type: "provider_turn.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            providerTurn: providerTurnPayload({
              context,
              status: "running",
              completedAt: null,
              tokenUsage: {
                usedTokens,
                ...(context.contextWindow === undefined
                  ? {}
                  : { maxTokens: context.contextWindow }),
                updatedAt: DateTime.formatIso(yield* DateTime.now),
              },
            }),
          });
        });

        const emitReconnect = Effect.fnUntraced(function* (
          context: ActiveCursorTurn,
          status: Parameters<typeof makeProviderRetryTurnItem>[0]["status"],
        ) {
          if (context.reconnect === undefined) return;
          const { startedAt, retry } = context.reconnect;
          if (status !== "running") context.reconnect = undefined;
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            turnItem: makeProviderRetryTurnItem({
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId: context.input.rootNodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              // The turn's failure row, which a failure that follows takes over.
              itemOrdinal: yield* resolveItemOrdinal(
                context,
                `terminal-failure:${context.providerTurnId}`,
              ),
              failure: makeProviderFailure({
                class: "transport_error",
                message: "The connection to Grok Build was interrupted.",
              }),
              retry,
              status,
              startedAt,
              updatedAt: yield* DateTime.now,
            }),
          });
        });

        const handleInteractionUpdate = Effect.fnUntraced(function* (
          context: ActiveCursorTurn,
          update: CursorAgentSdk.CursorAgentSdkUpdate,
        ) {
          if (context.finalized) {
            return;
          }
          if (update.type === "model-call-completed") {
            context.usage.modelCallCompleted(update.usage);
          } else if (update.type === "connection-state" && update.state === "reconnecting") {
            context.usage.requestEnded();
          }
          if (update.type === "turn-ended") {
            context.turnEnded = true;
            context.usage.requestEnded(update.usage);
          } else if (
            update.type === "step-started" ||
            update.type === "user-message-appended" ||
            update.type === "text-delta" ||
            update.type === "thinking-delta" ||
            update.type === "partial-tool-call" ||
            update.type === "tool-call-started" ||
            update.type === "tool-call-delta"
          ) {
            context.turnEnded = false;
          }
          if (context.repeatStopped) return;
          if (startsRepeatedCursorAnswer(context, update)) {
            yield* stopRepeatingRun(context);
            return;
          }
          switch (update.type) {
            case "text-delta":
              // Classify each assistant message on its own, so earlier
              // commentary does not hide a later standalone transport dump.
              if (context.assistant.current === null) {
                context.assistantReply = new CursorTransportFailure();
              }
              context.assistantReply.push(update.text);
              yield* completeReasoning(context);
              yield* appendTextSegment({
                context,
                stream: context.assistant,
                kind: "assistant",
                text: update.text,
              });
              yield* publishTextSegment(parentTarget(context), context.assistant, "assistant");
              return;
            case "thinking-delta":
              yield* completeAssistant(context);
              yield* appendTextSegment({
                context,
                stream: context.reasoning,
                kind: "reasoning",
                text: update.text,
              });
              yield* publishTextSegment(parentTarget(context), context.reasoning, "reasoning");
              return;
            case "thinking-completed":
              yield* completeReasoning(context);
              return;
            case "tool-call-started":
            case "partial-tool-call":
            case "tool-call-completed":
              yield* completeAssistant(context);
              yield* completeReasoning(context);
              yield* handleToolUpdate(context, update);
              return;
            case "tool-call-delta":
              yield* handleTaskUpdate(context, update);
              return;
            case "step-completed":
            case "turn-ended":
              yield* completeAssistant(context);
              yield* completeReasoning(context);
              return;
            case "model-call-completed":
              yield* publishContextUsage(context, update.usage);
              return;
            case "connection-state":
              if (update.state === "connected") {
                yield* emitReconnect(context, "completed");
                return;
              }
              context.reconnect = {
                startedAt: context.reconnect?.startedAt ?? (yield* DateTime.now),
                retry: { attempt: update.attempt, maxAttempts: null, retryDelayMs: null },
              };
              yield* emitReconnect(context, "running");
              return;
            case "summary-started":
              yield* completeAssistant(context);
              yield* completeReasoning(context);
              if (context.compaction?.status === "running") return;
              context.compaction = undefined;
              yield* emitCompaction(context, "running");
              return;
            case "summary-completed":
              if (context.compaction?.status === "completed") context.compaction = undefined;
              yield* emitCompaction(context, update.failed === true ? "failed" : "completed");
              if (update.failed !== true) {
                context.compacted = true;
                yield* forgetInstructions(context.run.agentId, context);
                yield* Ref.update(interruptedPrompt, (current) =>
                  current?.agent === context.run.agentId
                    ? { ...current, runtimeInstructions: undefined }
                    : current,
                );
              }
              return;
            case "shell-tool-call-delta":
            case "shell-output-delta": {
              const toolCallId =
                update.type === "shell-tool-call-delta" ? update.callId : update.event.toolCallId;
              const shell =
                typeof toolCallId === "string"
                  ? context.tools.get(toolCallId)
                  : Array.from(context.tools.values())
                      .toReversed()
                      .find((candidate) => candidate.toolCall.type === "shell");
              if (shell?.toolCall.type !== "shell") {
                return;
              }
              const chunk =
                update.type === "shell-tool-call-delta"
                  ? update.content
                  : shellOutputText(update.event);
              if (chunk.length === 0) return;
              // Persist output once; live hub deltas avoid quadratic event-store growth.
              shell.streamedOutput += chunk;
              // Trimming on every chunk would flatten and copy the whole tail each time.
              if (shell.streamedOutput.length > 2 * MAX_CURSOR_STREAMED_OUTPUT_CHARS) {
                shell.streamedOutput = streamedOutputTail(shell.streamedOutput);
              }
              yield* emitProviderEvent({
                type: "command_output.delta",
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                threadId: shell.target.threadId,
                itemId: idAllocator.derive.turnItemFromProviderItem({
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  nativeItemId: shell.callId,
                }),
                chunk,
              });
              return;
            }
            default:
              return;
          }
        });

        const billedUsage = (
          context: ActiveCursorTurn,
          status: OrchestrationV2ProviderTurn["status"],
        ) => {
          const turnTokenUsage = context.usage.toTurnTokenUsage(
            status === "completed",
            context.subagents.size > 0,
          );
          return turnTokenUsage === undefined ? {} : { turnTokenUsage };
        };

        const providerTurnPayload = (input: {
          readonly context: ActiveCursorTurn;
          readonly status: OrchestrationV2ProviderTurn["status"];
          readonly completedAt: DateTime.Utc | null;
          readonly tokenUsage?: OrchestrationV2ProviderTurn["tokenUsage"];
          readonly promptDropped?: true;
        }): OrchestrationV2ProviderTurn => ({
          id: input.context.providerTurnId,
          providerThreadId: input.context.input.providerThread.id,
          nodeId: input.context.input.rootNodeId,
          runAttemptId: input.context.input.attemptId,
          nativeTurnRef: !input.context.recorded
            ? null
            : {
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                nativeId: input.context.run.runId,
                strength: "strong",
              },
          ordinal: input.context.input.providerTurnOrdinal,
          status: input.status,
          startedAt: input.context.startedAt,
          completedAt: input.completedAt,
          ...(input.tokenUsage === undefined ? {} : { tokenUsage: input.tokenUsage }),
          ...(input.promptDropped === true ? { promptDropped: true as const } : {}),
          ...(input.completedAt === null ? {} : billedUsage(input.context, input.status)),
        });

        const finalizeTurn = Effect.fnUntraced(function* (input: {
          readonly context: ActiveCursorTurn;
          readonly status: Extract<
            OrchestrationV2ProviderTurn["status"],
            "completed" | "interrupted" | "failed" | "cancelled"
          >;
          readonly failure?: OrchestrationV2ProviderFailure;
          readonly rateLimited?: boolean;
          readonly threadDisposition?: "reusable" | "broken";
        }) {
          if (input.context.finalized) {
            return;
          }
          input.context.finalized = true;
          yield* input.context.approvals.close;
          const completedAt = yield* DateTime.now;
          for (const tool of input.context.tools.values()) {
            yield* emitToolArtifacts({
              active: tool,
              completed: true,
              // No completion event means the tool outcome is unknown.
              unfinishedStatus: input.status === "completed" ? "interrupted" : input.status,
            });
          }
          input.context.tools.clear();
          for (const subagent of input.context.subagents.values()) {
            if (!isOrchestrationV2WorkActive(subagent.task.status)) continue;
            yield* emitSubagent({
              context: input.context,
              callId: subagent.callId,
              toolCall: subagent.toolCall,
              completed: true,
              status: input.status === "completed" ? "idle" : input.status,
            });
          }
          yield* completeReasoning(input.context);
          yield* completeAssistant(input.context);
          const images = yield* showGeneratedImages(parentTarget(input.context));
          if (images !== undefined) {
            yield* appendTextSegment({
              context: input.context,
              stream: input.context.assistant,
              kind: "assistant",
              text: images,
            });
            yield* completeAssistant(input.context);
          }
          const { compaction, reconnect } = input.context;
          if (compaction?.status === "running") {
            yield* emitCompaction(
              input.context,
              input.status === "completed" ? "interrupted" : input.status,
            );
          }
          if (input.status !== "failed") yield* emitReconnect(input.context, input.status);
          // The turn's billed totals count every step; the checkpoint knows the final context fill.
          let contextUsage = yield* readCheckpointUsage(input.context);
          if (compaction?.status === "completed" && contextUsage !== undefined) {
            // Cursor sometimes leaves the size from before the compaction on the checkpoint.
            if (contextUsage.usedTokens === compaction.beforeTokenCount) {
              contextUsage = undefined;
            } else {
              yield* emitCompaction(input.context, "completed", contextUsage.usedTokens);
            }
          }
          // Cursor only keeps a run in conversation history once it saves its first checkpoint.
          const checkpointed = (
            input.context.session.runCheckpointed?.(input.context.run.runId) ??
            Effect.succeed(false)
          ).pipe(Effect.orElseSucceed(() => false));
          const promptDropped =
            input.context.local ||
            ((input.status === "failed" || input.status === "cancelled") &&
              input.context.prompt !== undefined &&
              !(yield* checkpointed));
          if (
            input.context.instructions !== undefined &&
            !input.context.compacted &&
            !promptDropped &&
            (input.status !== "interrupted" || (yield* checkpointed))
          ) {
            told.confirm(input.context.instructions);
          }
          yield* emitProviderEvent({
            type: "provider_turn.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            providerTurn: providerTurnPayload({
              context: input.context,
              status: input.status,
              completedAt,
              ...(promptDropped ? { promptDropped: true as const } : {}),
              ...(contextUsage === undefined
                ? {}
                : {
                    tokenUsage: {
                      usedTokens: contextUsage.usedTokens,
                      maxTokens: contextUsage.maxTokens,
                      updatedAt: DateTime.formatIso(completedAt),
                    },
                  }),
            }),
          });
          yield* emitProviderThread({
            ...input.context.input.providerThread,
            providerSessionId: session.id,
            status: "active",
            firstRunOrdinal:
              input.context.input.providerThread.firstRunOrdinal ?? input.context.input.runOrdinal,
            lastRunOrdinal: input.context.input.runOrdinal,
            goal: input.context.goal.settle(
              input.status === "completed"
                ? "completed"
                : promptDropped
                  ? "undelivered"
                  : "stopped",
            ),
            // Later than any shell update published while this turn finalized, or the store keeps
            // that update's older instruction record.
            updatedAt: yield* DateTime.now,
          });
          const threadDisposition = input.threadDisposition ?? "reusable";
          const { keptModel } = input.context;
          const reported = input.failure ?? makeProviderFailure({ class: "provider_error" });
          const resetAt =
            input.status === "failed" &&
            reported.class === "usage_limit" &&
            adapterOptions.readUsageLimits !== undefined
              ? yield* cursorUsageLimitResetAt(adapterOptions.readUsageLimits)
              : undefined;
          const failure = resetAt === undefined ? reported : { ...reported, resetAt };
          yield* emitProviderEvent(
            input.status === "failed"
              ? {
                  type: "turn.terminal",
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  providerThreadId: input.context.input.providerThread.id,
                  providerTurnId: input.context.providerTurnId,
                  runOrdinal: input.context.input.runOrdinal,
                  failureItemOrdinal: yield* resolveItemOrdinal(
                    input.context,
                    `terminal-failure:${input.context.providerTurnId}`,
                  ),
                  status: input.status,
                  failure:
                    keptModel === undefined
                      ? failure
                      : {
                          ...failure,
                          message: makeProviderFailure({
                            message: `${keptModel} ${failure.message}`,
                          }).message,
                        },
                  ...(reconnect === undefined
                    ? {}
                    : { retry: reconnect.retry, retryStartedAt: reconnect.startedAt }),
                  ...(input.rateLimited ? { rateLimited: true } : {}),
                  // One spent window can leave other models usable, so delegates keep waiting
                  // for the account-wide check of the next usage read.
                  ...(resetAt === undefined
                    ? {}
                    : { modelCooldown: { resetAt: null, accountResetAt: null } }),
                  threadDisposition,
                  ...(promptDropped ? { promptDropped: true as const } : {}),
                }
              : {
                  type: "turn.terminal",
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  providerThreadId: input.context.input.providerThread.id,
                  providerTurnId: input.context.providerTurnId,
                  runOrdinal: input.context.input.runOrdinal,
                  status: input.status,
                  failure: null,
                  threadDisposition,
                  ...(promptDropped ? { promptDropped: true as const } : {}),
                },
          );
          if (input.context.runtimeInstructions !== undefined) {
            told.runtime =
              input.status === "completed" && !input.context.compacted
                ? input.context.runtimeInstructions
                : undefined;
          }
          if (input.status === "interrupted" && input.context.prompt !== undefined) {
            yield* Ref.set(interruptedPrompt, {
              agent: input.context.run.agentId,
              runId: input.context.run.runId,
              text: input.context.prompt,
              message: input.context.message,
              instructions: input.context.compacted ? undefined : input.context.instructions,
              runtimeInstructions: input.context.compacted
                ? undefined
                : input.context.runtimeInstructions,
            });
          }
          yield* Ref.update(activeTurn, (current) =>
            current?.providerTurnId === input.context.providerTurnId ? null : current,
          );
          yield* reportAgentGone;
          yield* Deferred.succeed(input.context.completed, undefined);
        });

        const isResumeFailureAfterTurnEnded = (context: ActiveCursorTurn, result: RunResult) =>
          context.turnEnded &&
          result.status === "error" &&
          CURSOR_POST_TURN_RETRY_ERRORS.has(result.error?.message ?? "");

        const terminalStatus = (
          context: ActiveCursorTurn,
          result: RunResult,
        ): Extract<
          OrchestrationV2ProviderTurn["status"],
          "completed" | "interrupted" | "failed" | "cancelled"
        > => {
          if (context.interrupted) {
            return "interrupted";
          }
          if (context.repeatStopped) {
            return "completed";
          }
          switch (result.status) {
            case "finished":
              return "completed";
            case "cancelled":
              return "cancelled";
            case "error":
              return isResumeFailureAfterTurnEnded(context, result) ? "completed" : "failed";
          }
        };

        const resolveWorkspaceMcpServers = (
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
          environment: NodeJS.ProcessEnv,
        ) => {
          const { cwd } = runtimePolicy;
          return cwd === null
            ? Effect.succeed({})
            : cursorWorkspaceMcpServers(cwd, environment, {
                includeProject: cursorLoadsProjectConfig(runtimePolicy, platform),
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                // Unreadable Cursor state leaves startup to the SDK rather than failing the turn.
                Effect.catch((cause) =>
                  Effect.logWarning("orchestration-v2.cursor-workspace-mcp-unresolved", {
                    cwd,
                    cause,
                  }).pipe(Effect.as({})),
                ),
              );
        };

        const openAgent = Effect.fnUntraced(function* (openInput: {
          readonly operation: "create" | "resume";
          readonly threadId: ThreadId;
          readonly modelSelection: ModelSelection;
          readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
          readonly agentId?: string;
          readonly storeCwd?: string | undefined;
          readonly forkFrom?: CursorAgentSdk.CursorAgentSdkOpenInput["forkFrom"];
          readonly reportLaunch?: boolean;
          /** Other callers pass the session's opening policy, so only a turn checks its variables. */
          readonly forTurn?: boolean;
          readonly isShellWake?: boolean;
          readonly summarize?: boolean;
        }) {
          const existing = yield* Ref.get(liveAgent);
          const captain = McpProviderSession.isCaptainSession(
            yield* mcpSessions.read(openInput.threadId),
          );
          const cwd = openInput.runtimePolicy.cwd ?? process.cwd();
          const storeCwd =
            openInput.storeCwd ??
            (openInput.operation === "resume"
              ? existing !== null && existing.nativeThreadId === openInput.agentId
                ? existing.storeCwd
                : input.resumeFromSession?.cwd
              : undefined) ??
            cwd;
          if (
            existing !== null &&
            openInput.operation === "resume" &&
            existing.nativeThreadId === openInput.agentId &&
            existing.session.isAlive?.() !== false &&
            (openInput.forTurn !== true ||
              (existing.captain === captain &&
                (yield* canReuseWorkspaceEnvironment(
                  existing,
                  openInput.runtimePolicy,
                  backgroundShells.size > 0,
                  openInput.isShellWake === true,
                )))) &&
            // agent.summarize() takes no model and runs on the agent's own, so a switched model
            // needs a reopened agent. Closing one stops its background shells, so those keep it.
            (openInput.summarize !== true ||
              backgroundShells.size > 0 ||
              modelSelectionsEqual(existing.modelSelection, openInput.modelSelection))
          ) {
            return existing;
          }
          const options = makeCursorAgentOptions({
            captain,
            ...(apiKey === undefined ? {} : { apiKey }),
            modelSelection: openInput.modelSelection,
            models: adapterOptions.getModels?.() ?? [],
            sdkModels: adapterOptions.getSdkModels?.() ?? [],
            runtimePolicy: openInput.runtimePolicy,
            platform,
            threadId: openInput.threadId,
          });
          if (
            platform === "win32" &&
            openInput.runtimePolicy.sandboxPolicy === undefined &&
            openInput.runtimePolicy.runtimeMode !== "full-access" &&
            options.local?.sandboxOptions?.enabled === false &&
            !(yield* Ref.getAndSet(warnedUnsupportedSandbox, true))
          ) {
            yield* Effect.logWarning(
              "Grok Build cannot sandbox the filesystem on Windows; this thread runs without filesystem isolation.",
            );
          }
          if (openInput.reportLaunch === true) {
            yield* emitStartupPhase("launch");
          }
          const environment = openInput.runtimePolicy.environment ?? {};
          const policy = cursorRuntimeAgentPolicy(openInput.runtimePolicy, platform);
          // Only the open can be interrupted. Later, the new agent or the old one would never be
          // closed and would keep the shared worker running.
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const sdkSession = yield* restore(
                runner
                  .open({
                    operation: openInput.operation,
                    ...(openInput.agentId === undefined ? {} : { agentId: openInput.agentId }),
                    storeCwd,
                    ...(openInput.forkFrom === undefined ? {} : { forkFrom: openInput.forkFrom }),
                    options,
                    threadId: openInput.threadId,
                    providerSessionId: input.providerSessionId,
                    env: environment,
                  })
                  .pipe(
                    // The SDK session lives until this session closes it, not until the caller's scope ends.
                    Scope.provide(sessionScope),
                    Effect.mapError(classifyCursorRejection(openInput.modelSelection, platform)),
                    Effect.onError(() => emitStartupPhase(undefined)),
                  ),
              );
              const next = {
                nativeThreadId: sdkSession.agentId,
                storeCwd,
                session: sdkSession,
                environment,
                policy,
                captain,
                modelSelection: openInput.modelSelection,
              } satisfies CursorLiveAgent;
              yield* Ref.set(liveAgent, next);
              // Closed only now: the last agent to close ends the shared worker, and with it any detached
              // server the agent started, which nothing reports.
              if (existing !== null) yield* existing.session.close.pipe(Effect.ignore);
              if (sdkSession.ended !== undefined) {
                yield* sdkSession.ended.pipe(
                  Effect.andThen(reportAgentGone),
                  Effect.forkIn(sessionScope),
                );
              }
              return next;
            }),
          );
        });

        // Coalesce bursts of steers without keeping stale plugin permissions for the whole session.
        const cursorSkills = yield* Cache.make({
          capacity: 1,
          timeToLive: "10 seconds",
          lookup: (cwd: string | undefined) =>
            discoverCursorSkills(
              cwd,
              adapterOptions.environment,
              adapterOptions.readEnabledPlugins,
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.map(
                (skills) =>
                  new Map(
                    skills
                      .filter((skill) => skill.enabled && skill.userInvocable !== false)
                      .map((skill) => [skill.name, skill]),
                  ),
              ),
            ),
        });
        // Read as each turn starts; its steers hide the same skills as the run they join.
        let disabledSkills: ReadonlyArray<string> = [];
        const resolveCursorSkillText = Effect.fn("CursorAdapter.resolveCursorSkillText")(function* (
          rawText: string,
          cwd: string | undefined,
          inlineContextLength = 0,
        ) {
          // Mentions in inline handoff history are history, not this turn's skill.
          const ownText = rawText.slice(inlineContextLength);
          const skillNames = cursorInvokedSkillNames(ownText);
          if (skillNames.size === 0) return rawText;
          const known = yield* Cache.get(cursorSkills, cwd);
          const skillsByName =
            disabledSkills.length === 0
              ? known
              : new Map([...known].filter(([name]) => !isSkillDisabled(disabledSkills, name)));
          const text = rewriteCursorSkillMentions(ownText, new Set(skillsByName.keys()));
          const invoked = yield* Effect.forEach(skillNames, (name) => {
            const skill = skillsByName.get(name);
            return skill?.userInvocationOnly === true
              ? fileSystem.readFileString(skill.path).pipe(
                  Effect.map((contents) => [{ name, contents }]),
                  Effect.orElseSucceed(() => []),
                )
              : Effect.succeed([]);
          });
          return appendCursorInvokedSkills(
            rawText.slice(0, inlineContextLength) + text,
            invoked.flat(),
          );
        });
        const readImages = (attachments: ReadonlyArray<ChatAttachment>) =>
          Effect.forEach(
            attachments.filter(isProviderNativeImageAttachment),
            (attachment: ChatAttachment) =>
              Effect.gen(function* () {
                const path = host.resolveAttachmentPath(attachment);
                if (path === null) {
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CursorAgentSdk.CURSOR_PROVIDER,
                    detail: `Invalid attachment id '${attachment.id}'.`,
                  });
                }
                const bytes = yield* fileSystem.readFile(path).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: CursorAgentSdk.CURSOR_PROVIDER,
                        detail: `Failed to read attachment '${attachment.id}'.`,
                        reason: "attachment_unreadable",
                        payload: cause,
                      }),
                  ),
                );
                return {
                  data: Buffer.from(bytes).toString("base64"),
                  mimeType: imageMimeTypeFromBytes(bytes) ?? attachment.mimeType,
                };
              }),
            { concurrency: 1 },
          );
        const resolveUserMessage = Effect.fnUntraced(function* (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
          mcpServers: Record<string, McpServerConfig> | undefined,
          promptAccess: ToolAccess | undefined,
          captain: boolean,
          interrupted: string | undefined,
        ) {
          const rawText = turnInput.message.text;
          if (isCompressCommand(turnInput.message)) {
            return {
              message: "/compress",
              prompt: undefined,
              instructions: undefined,
              runtimeInstructions: undefined,
            };
          }
          const newText = yield* providerMessageTextWithAttachmentPaths({
            text: yield* resolveCursorSkillText(
              rawText,
              turnInput.runtimePolicy.cwd ?? undefined,
              turnInput.inlineContextLength,
            ),
            attachments: turnInput.message.attachments,
            resolveAttachmentPath: host.resolveAttachmentPath,
            resolveExtractedTextPath: host.resolveExtractedTextPath,
          });
          const prompt =
            interrupted === undefined
              ? newText
              : `Your previous turn was interrupted and is missing from your history. Some of its work may already be done. Its request was:\n\n${interrupted}\n\nThe new message, which may continue or change that request:\n\n${newText}`;
          const { text: userText, added: instructions } = told.prepare(prompt, promptAccess);
          const images = yield* readImages(turnInput.message.attachments);
          if (userText.length === 0 && images.length === 0) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              detail: "Grok Build turn requires non-empty text or attachments.",
            });
          }
          const runtimeInstructions = buildRuntimeInstructions({
            agentFeedback: mcpServers === undefined ? "off" : (turnInput.agentFeedback ?? "off"),
            harness: "Cursor",
            model: turnInput.modelSelection.model,
            reasoningEffort: cursorSdkReasoningEffort(
              cursorSdkModelSelection(turnInput.modelSelection, adapterOptions.getModels?.() ?? []),
            ),
            runtimePolicy: turnInput.runtimePolicy,
            pullRequestLinking: !captain,
          });
          // Resend only on a new/compacted/rewound conversation or when the instructions change.
          // They name the turn's model, so they stay on the prompt: changing the durable rule
          // rebuilds the cached prompt.
          const sendRuntimeInstructions = told.runtime !== runtimeInstructions;
          const text = sendRuntimeInstructions
            ? userText.length === 0
              ? runtimeInstructions
              : `${userText}\n\n${runtimeInstructions}`
            : userText;
          return {
            message: images.length === 0 ? text : ({ text, images } satisfies SDKUserMessage),
            prompt,
            instructions,
            runtimeInstructions: sendRuntimeInstructions ? runtimeInstructions : undefined,
          };
        });

        const startTurn = Effect.fn("CursorAdapter.startTurn")(
          function* (turnInput: ProviderAdapter.ProviderAdapterTurnInput) {
            const current = yield* Ref.get(activeTurn);
            if (current !== null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                detail: `Grok Build provider turn ${current.providerTurnId} is still active.`,
                reason: "previous_turn_active",
              });
            }
            const agentId = nativeThreadId(turnInput.providerThread);
            const agent = yield* openAgent({
              operation: "resume",
              agentId,
              storeCwd: turnInput.providerThread.nativeMetadata?.cursorStoreCwd,
              threadId: turnInput.threadId,
              modelSelection: turnInput.modelSelection,
              runtimePolicy: turnInput.runtimePolicy,
              reportLaunch: true,
              forTurn: true,
              isShellWake: shellWakes.delete(turnInput.message.messageId),
              summarize: isCompressCommand(turnInput.message),
            });
            const environment = withWorkspaceEnvironment(adapterOptions.environment, agent);
            const previousGoal = turnInput.providerThread.goal ?? null;
            const { readGoal, clearGoal } = agent.session;
            const goalCommand = readGoal === undefined ? null : parseCursorGoalCommand(turnInput);
            const cleared =
              goalCommand?.type === "clear" && clearGoal !== undefined ? yield* clearGoal : null;
            const goalControl =
              readGoal === undefined || goalCommand === null || goalCommand.type === "set"
                ? undefined
                : applyGoalControl(
                    goalCommand.type,
                    goalCommand.type === "clear" ? (cleared?.goal ?? null) : yield* readGoal,
                    previousGoal,
                  );
            const localTurn = goalControl?.type === "settle" ? goalControl : undefined;
            const goalPrompt =
              goalCommand?.type === "set"
                ? startGoalPrompt(goalCommand.objective)
                : goalControl?.type === "pursue"
                  ? goalControl.prompt
                  : undefined;
            const mcpSession = yield* McpProviderSession.withCommandsOnFirstUse(
              yield* mcpSessions.read(turnInput.threadId),
              {
                agent: "cursor",
                cwd: turnInput.runtimePolicy.cwd ?? process.cwd(),
                environment,
              },
            );
            disabledSkills = mcpSession?.tools?.disabledSkills ?? [];
            told.restore(agent.nativeThreadId, turnInput.providerThread);
            const interrupted = yield* Ref.get(interruptedPrompt);
            const runCheckpointed = (runId?: string) =>
              agent.session.runCheckpointed?.(runId) ?? Effect.succeed(false);
            const lost =
              interrupted?.agent === agent.nativeThreadId &&
              !(yield* runCheckpointed(interrupted.runId))
                ? interrupted
                : undefined;
            const lostGoalRequest =
              lost !== undefined && goalRequest?.nativeRunId === lost.runId
                ? goalRequest
                : undefined;
            const dropped =
              lostGoalRequest === undefined ||
              turnInput.resume === true ||
              lostGoalRequest.runId === turnInput.runId
                ? lost
                : undefined;
            const carried = dropped === undefined ? lostGoalRequest?.carried : dropped.text;
            // Cursor's ResumeAction continues from the latest checkpoint, which only holds a stopped
            // request once that run checkpointed; an earlier stop replays the request it dropped.
            const resume =
              turnInput.resume !== true
                ? undefined
                : dropped !== undefined
                  ? ("replay" as const)
                  : interrupted?.agent === agent.nativeThreadId ||
                      (yield* Ref.get(resumedAgent)) === agent.nativeThreadId ||
                      (yield* runCheckpointed())
                    ? ("native" as const)
                    : undefined;
            if (turnInput.resume === true && resume === undefined) {
              return yield* new ProviderAdapter.ProviderResumeUnsupportedError({
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                providerThreadId: turnInput.providerThread.id,
              });
            }
            const keptModel =
              resume !== undefined ||
              !isCompressCommand(turnInput.message) ||
              agent.modelSelection.model === turnInput.modelSelection.model
                ? undefined
                : `Compaction used "${agent.modelSelection.model}", not "${turnInput.modelSelection.model}", because a background shell was still running. Once the shell ends, send /compact again.`;
            const pursue =
              goalCommand === null
                ? (dropped !== undefined && lostGoalRequest?.pursue === true) ||
                  continuesGoal(turnInput, previousGoal, restartedGoalRuns.has(turnInput.runId))
                : goalControl?.type === "pursue";
            const goal = new CursorRunGoal(
              localTurn === undefined ? previousGoal : localTurn.goal,
              pursue,
              DateTime.formatIso(yield* DateTime.now),
            );
            const pendingUpdates: Array<CursorAgentSdk.CursorAgentSdkUpdate> = [];
            let context: ActiveCursorTurn | null = null;
            let starting = true;
            const turnApprovals = approvals.forTurn();
            const onGoal = Effect.fnUntraced(function* (
              native: CursorNativeGoal | null,
              continuing: boolean,
            ) {
              if (goal.observe(native) && context !== null && !context.finalized) {
                const published = yield* Ref.get(publishedProviderThread);
                if (published !== null) {
                  yield* emitProviderThread({
                    ...published,
                    goal: goal.shown,
                    updatedAt: yield* DateTime.now,
                  });
                }
              }
              if (!continuing || !goal.pursuing) return false;
              return goal.continues(
                (yield* mcpSession?.hasPendingWake ?? Effect.succeed(false)) ||
                  [...backgroundShells.values()].some(
                    (shell) =>
                      shell.awaited && shell.providerThreadId === turnInput.providerThread.id,
                  ),
              );
            });
            // The message depends on which servers run, so a retry without blocked servers rebuilds it.
            const sendWithout = Effect.fnUntraced(function* (blocked: ReadonlySet<string>) {
              if (localTurn !== undefined) {
                const runId = cleared?.runId ?? `goal-command:${turnInput.attemptId}`;
                return {
                  sdkRun: {
                    runId,
                    agentId: agent.nativeThreadId,
                    wait: Effect.succeed<RunResult>({
                      id: runId,
                      status: "finished",
                      ...(localTurn.reply === null ? {} : { result: localTurn.reply }),
                    }),
                    cancel: Effect.void,
                  } satisfies CursorAgentSdk.CursorAgentSdkRun,
                  mcpServers: undefined,
                  message: "",
                  prompt: undefined,
                  instructions: undefined,
                  runtimeInstructions: undefined,
                  compacted: false,
                };
              }
              const mcpServers = blocked.has(T3_MCP_SERVER)
                ? undefined
                : cursorMcpServers(mcpSession);
              // A captain gets its own instructions and only T3's tools.
              const { captain } = agent;
              const access =
                mcpServers === undefined || captain
                  ? undefined
                  : {
                      device: mcpSession?.capabilities?.has("device") === true,
                      browser: mcpSession?.capabilities?.has("preview") === true,
                    };
              // Cursor's request context keeps T3's instructions through compaction. Without
              // that hook they ride on the prompt.
              const durable = agent.session.editsRequestContext === true;
              const durableInstructions = durable ? told.durable(access, captain) : undefined;
              // Restricted agents open without project settings, so their rules come separately.
              const projectRules = captain
                ? ("user" as const)
                : !cursorLoadsProjectConfig(turnInput.runtimePolicy, platform);
              // A replay resends the stopped request as written, with any instructions it carried.
              const { message, prompt, instructions, runtimeInstructions } =
                resume === "native"
                  ? {
                      message: "",
                      prompt: undefined,
                      // Sends no prompt. A stopped run that checkpointed normally recorded these.
                      instructions: undefined,
                      runtimeInstructions:
                        interrupted?.agent === agent.nativeThreadId
                          ? interrupted.runtimeInstructions
                          : undefined,
                    }
                  : resume === "replay"
                    ? {
                        message: dropped!.message,
                        prompt: dropped!.text,
                        instructions: dropped!.instructions,
                        runtimeInstructions: dropped!.runtimeInstructions,
                      }
                    : yield* resolveUserMessage(
                        goalPrompt === undefined
                          ? turnInput
                          : { ...turnInput, message: { ...turnInput.message, text: goalPrompt } },
                        mcpServers,
                        durable ? undefined : access,
                        captain,
                        carried,
                      );
              const compacted = resume === undefined && prompt === undefined;
              // Every inline server goes only here, read again each turn: Cursor checks an agent's own
              // servers against team MCP policy on every run, even when a send replaces them.
              const turnMcpServers: Record<string, McpServerConfig> = {
                ...(captain
                  ? {}
                  : yield* resolveWorkspaceMcpServers(turnInput.runtimePolicy, environment)),
                ...mcpServers,
              };
              for (const name of blocked) delete turnMcpServers[name];
              const sdkRun = yield* agent.session
                .send({
                  message,
                  summarize: compacted,
                  resume: resume === "native",
                  ...(!durable ||
                  (durableInstructions === undefined &&
                    disabledSkills.length === 0 &&
                    !projectRules)
                    ? {}
                    : {
                        requestContext: {
                          ...(durableInstructions === undefined
                            ? {}
                            : { instructions: durableInstructions }),
                          ...(disabledSkills.length === 0 ? {} : { disabledSkills }),
                          ...(projectRules ? { projectRules } : {}),
                        },
                      }),
                  options: {
                    model: cursorSdkModelSelection(
                      turnInput.modelSelection,
                      adapterOptions.getModels?.() ?? [],
                      adapterOptions.getSdkModels?.() ?? [],
                    ),
                    mode: turnInput.runtimePolicy.interactionMode === "plan" ? "plan" : "agent",
                    ...(Object.keys(turnMcpServers).length === 0
                      ? {}
                      : { mcpServers: turnMcpServers }),
                  },
                  onDelta: (update) => {
                    if (context === null) {
                      return Effect.sync(() => {
                        pendingUpdates.push(update);
                      });
                    }
                    return handleInteractionUpdate(context, update);
                  },
                  ...(agent.policy.asksApproval ? { onToolApproval: turnApprovals.decide } : {}),
                  // A captain asks through `message_user` and never holds its turn open.
                  ...(captain ? {} : { onQuestion: turnApprovals.askQuestions }),
                  onBackgroundShell: (shell) => onBackgroundShell(turnInput, shell),
                  onGoal,
                  onStartupPhase: (phase) => (starting ? emitStartupPhase(phase) : Effect.void),
                  ...(turnInput.onPromptOffer === undefined
                    ? {}
                    : { onPromptReady: turnInput.onPromptOffer }),
                })
                .pipe(
                  Effect.mapError(
                    classifyCursorRejection(
                      compacted ? agent.modelSelection : turnInput.modelSelection,
                      platform,
                    ),
                  ),
                );
              return {
                sdkRun,
                mcpServers,
                message,
                prompt,
                instructions,
                runtimeInstructions,
                compacted,
              };
            });
            // The SDK names every blocked server at once, so one retry without them is enough.
            let noticeServers: ReadonlyArray<string> = [];
            const skipped = yield* Ref.get(blockedMcpServers);
            const {
              sdkRun,
              mcpServers,
              message,
              prompt,
              instructions,
              runtimeInstructions,
              compacted,
            } = yield* sendWithout(skipped).pipe(
              Effect.catch((error) => {
                const servers = CursorAgentSdk.blockedInlineMcpServers(error);
                if (servers.length === 0) return Effect.fail(error);
                const blocked = new Set([...skipped, ...servers]);
                return Effect.logWarning("orchestration-v2.cursor-mcp-servers-blocked", {
                  providerSessionId: input.providerSessionId,
                  servers,
                }).pipe(
                  Effect.andThen(sendWithout(blocked)),
                  // Kept only once a turn starts without them, so a failed retry still warns next time.
                  Effect.tap(() =>
                    Ref.set(blockedMcpServers, blocked).pipe(
                      Effect.andThen(
                        Effect.sync(() => {
                          noticeServers = servers;
                        }),
                      ),
                    ),
                  ),
                );
              }),
              Effect.mapError((cause) =>
                keptModel === undefined
                  ? cause
                  : new CursorCompactionKeptModelError({ keptModel, cause }),
              ),
              Effect.ensuring(
                Effect.suspend(() => {
                  starting = false;
                  return emitStartupPhase(undefined);
                }),
              ),
            );
            if (compacted) {
              yield* forgetInstructions(agent.nativeThreadId);
            }
            if (!compacted && localTurn === undefined) {
              yield* Ref.update(liveAgent, (live) =>
                live?.session === agent.session
                  ? { ...live, modelSelection: turnInput.modelSelection }
                  : live,
              );
            }
            // A native resume still continues the stopped request.
            if (!compacted && resume !== "native" && localTurn === undefined) {
              yield* Ref.set(interruptedPrompt, null);
              const kept = dropped === undefined ? undefined : lostGoalRequest;
              goalRequest =
                goalPrompt === undefined && kept === undefined
                  ? undefined
                  : {
                      nativeRunId: sdkRun.runId,
                      runId: turnInput.runId,
                      pursue,
                      carried: kept === undefined ? carried : kept.carried,
                    };
            }
            if (!compacted && localTurn === undefined) {
              restartedGoalRuns.delete(turnInput.runId);
              yield* Ref.set(resumedAgent, resume === "native" ? agent.nativeThreadId : null);
            }
            const startedAt = yield* DateTime.now;
            const completed = yield* Deferred.make<void, never>();
            const providerTurnId = idAllocator.derive.providerTurn({
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              nativeTurnId: sdkRun.runId,
            });
            context = {
              input: turnInput,
              run: sdkRun,
              providerTurnId,
              startedAt,
              completed,
              itemOrdinals: new Map(),
              tools: new Map(),
              subagents: new Map(),
              assistant: {
                current: null,
                nextSegment: 0,
              },
              images: new CursorGeneratedImages(),
              assistantReply: new CursorTransportFailure(),
              reasoning: {
                current: null,
                nextSegment: 0,
              },
              prompt,
              message,
              instructions,
              runtimeInstructions,
              keptModel,
              compacted,
              interrupted: false,
              finalized: false,
              turnEnded: false,
              stepAnswered: false,
              answerPasses: 0,
              repeatStopped: false,
              session: agent.session,
              approvals: turnApprovals,
              usage: new CursorRunUsage(),
              contextTokens: turnInput.providerThread.contextUsage?.usedTokens,
              // The thread's last window may belong to the model it used before.
              contextWindow: cursorContextWindowTokens(
                turnInput.modelSelection,
                adapterOptions.getModels?.() ?? [],
              ),
              compaction: undefined,
              reconnect: undefined,
              goal,
              local: localTurn !== undefined,
              recorded: localTurn === undefined || cleared !== null,
            };
            yield* Ref.set(activeTurn, context);
            latestRunId = turnInput.runId;
            yield* emitProviderEvent({
              type: "provider_turn.updated",
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              providerTurn: providerTurnPayload({
                context,
                status: "running",
                completedAt: null,
              }),
            });
            yield* emitProviderThread({
              ...turnInput.providerThread,
              providerSessionId: session.id,
              status: "active",
              goal: goal.shown,
              updatedAt: startedAt,
            });
            if (noticeServers.length > 0) {
              yield* emitNotice(context, cursorBlockedMcpServersNotice(noticeServers));
            }
            for (const update of pendingUpdates) {
              yield* handleInteractionUpdate(context, update);
            }
            const opened = context;
            yield* turnApprovals.open({
              input: turnInput,
              providerTurnId,
              sandboxed: agent.policy.sandboxEnabled,
              // With Auto-review on, a T3 tool reaches approval only when something flagged it.
              trustsT3Tools: mcpServers !== undefined && !agent.policy.autoReview,
              nextOrdinal: (key) => resolveItemOrdinal(opened, key),
              onCancel: () => {
                opened.interrupted = true;
              },
            });

            yield* sdkRun.wait.pipe(
              Effect.flatMap((result) =>
                Effect.gen(function* () {
                  if (
                    context !== null &&
                    context.assistant.nextSegment === 0 &&
                    // A summarize run's result is the summary, not an answer.
                    !compacted &&
                    // Text from a resume that made no progress is not the turn's answer.
                    !isResumeFailureAfterTurnEnded(context, result) &&
                    result.result !== undefined &&
                    result.result.length > 0
                  ) {
                    context.assistantReply.push(result.result);
                    yield* appendTextSegment({
                      context,
                      stream: context.assistant,
                      kind: "assistant",
                      text: result.result,
                    });
                  }
                  if (context !== null && isResumeFailureAfterTurnEnded(context, result)) {
                    yield* Effect.logWarning(
                      "orchestration-v2.cursor-resume-failed-after-turn-ended",
                      {
                        providerSessionId: input.providerSessionId,
                        providerThreadId: turnInput.providerThread.id,
                        providerTurnId,
                      },
                    );
                  }
                  if (context !== null) {
                    const transportFailure = context.assistantReply.failure;
                    const status =
                      transportFailure === undefined ? terminalStatus(context, result) : "failed";
                    yield* finalizeTurn({
                      context,
                      status,
                      ...(status === "failed"
                        ? transportFailure === undefined
                          ? cursorTurnFailure({
                              cause: result.error,
                              // makeProviderFailure never reads a cause's own text.
                              message: result.error?.message,
                              class: "provider_error",
                            })
                          : {
                              failure: makeProviderFailure({
                                message: transportFailure,
                                class: "transport_error",
                              }),
                            }
                        : {}),
                    });
                  }
                }),
              ),
              Effect.catch((cause) =>
                Effect.gen(function* () {
                  if (context !== null) {
                    yield* finalizeTurn({
                      context,
                      status: context.interrupted
                        ? "interrupted"
                        : context.repeatStopped
                          ? "completed"
                          : "failed",
                      ...(context.interrupted || context.repeatStopped
                        ? {}
                        : cursorTurnFailure({
                            cause,
                            message: CursorAgentSdk.isCursorAgentSdkRunnerError(cause)
                              ? CursorAgentSdk.cursorSdkFailureMessage(cause)
                              : undefined,
                            class: "transport_error",
                          })),
                    });
                  }
                  yield* Effect.logWarning("orchestration-v2.cursor-run-failed", {
                    providerSessionId: input.providerSessionId,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId,
                    cause,
                  });
                }),
              ),
              Effect.forkIn(sessionScope),
            );
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.ensuring(Effect.suspend(() => emitStartupPhase(undefined))),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: CursorAgentSdk.CURSOR_PROVIDER,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    cause,
                    ...(isCursorBackgroundWorkBlocksRestartError(cause)
                      ? { refusedBeforePrompt: true }
                      : {}),
                  }),
              ),
            ),
        );

        const closeSession = Effect.fnUntraced(function* () {
          yield* stopBackgroundShells();
          yield* (yield* Ref.get(activeTurn))?.approvals.close ?? Effect.void;
          const existing = yield* Ref.get(liveAgent);
          if (existing !== null) {
            yield* existing.session.close.pipe(Effect.ignore);
            yield* Ref.set(liveAgent, null);
          }
          yield* runner.assertComplete.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.cursor-runner-incomplete", {
                providerSessionId: input.providerSessionId,
                cause,
              }),
            ),
          );
        });
        yield* Effect.addFinalizer(() => closeSession());

        const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
          instanceId: adapterOptions.instanceId,
          driver: CursorAgentSdk.CURSOR_PROVIDER,
          providerSessionId: input.providerSessionId,
          get providerSession() {
            const phase = startupPhase ?? (nextTurnLaunches() ? "launch" : undefined);
            return phase === undefined ? session : { ...session, startupPhase: phase };
          },
          getModelContextWindow: (selection) =>
            selection.instanceId === adapterOptions.instanceId
              ? cursorContextWindowTokens(selection, adapterOptions.getModels?.() ?? [])
              : undefined,
          events: Stream.fromEffectRepeat(Queue.take(events)),
          // closeSession stops every shell, so idle release must wait while any still runs.
          backgroundTasksEndWithProcess: true,
          hasPendingBackgroundWork: Effect.sync(() => backgroundShells.size > 0),
          hasPendingBackgroundWorkForThread: (providerThread) =>
            Effect.sync(() =>
              [...backgroundShells.values()].some(
                (shell) => shell.providerThreadId === providerThread.id,
              ),
            ),
          // Cursor takes a steer at its next step, which a long tool or subagent holds back for minutes.
          reportsSteerAcceptance: true,
          ensureThread: Effect.fn("CursorAdapter.ensureThread")(
            function* (threadInput: ProviderAdapter.ProviderAdapterEnsureThreadInput) {
              const opened = yield* openAgent({
                operation: "create",
                threadId: threadInput.threadId,
                modelSelection: threadInput.modelSelection,
                runtimePolicy: threadInput.runtimePolicy,
                reportLaunch: true,
              });
              const now = yield* DateTime.now;
              return makeProviderThread({
                idAllocator,
                providerInstanceId: adapterOptions.instanceId,
                appThreadId: threadInput.threadId,
                providerSessionId: input.providerSessionId,
                nativeThreadId: opened.nativeThreadId,
                storeCwd: opened.storeCwd,
                now,
              });
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterEnsureThreadError({
                      driver: CursorAgentSdk.CURSOR_PROVIDER,
                      threadId: threadInput.threadId,
                      cause,
                    }),
                ),
              ),
          ),
          resumeThread: Effect.fn("CursorAdapter.resumeThread")(
            function* (threadInput: {
              readonly providerThread: OrchestrationV2ProviderThread;
              readonly restartContinuationRunId?: ProviderAdapter.ProviderAdapterTurnInput["runId"];
            }) {
              const agentId = nativeThreadId(threadInput.providerThread);
              const opened = yield* openAgent({
                operation: "resume",
                agentId,
                storeCwd: threadInput.providerThread.nativeMetadata?.cursorStoreCwd,
                threadId: threadInput.providerThread.appThreadId ?? input.threadId,
                modelSelection: input.modelSelection,
                runtimePolicy: input.runtimePolicy,
                reportLaunch: true,
              });
              // Read here: a continuation that reports lost background work omits this on its turn.
              if (
                threadInput.restartContinuationRunId !== undefined &&
                threadInput.providerThread.goal?.status === "active"
              ) {
                restartedGoalRuns.add(threadInput.restartContinuationRunId);
              }
              const now = yield* DateTime.now;
              // Every shell change is published, so a thread not published yet has none.
              const published = yield* Ref.get(publishedProviderThread);
              return {
                ...threadInput.providerThread,
                pendingBackgroundTasks:
                  published?.id === threadInput.providerThread.id
                    ? published.pendingBackgroundTasks
                    : [],
                nativeMetadata: {
                  ...threadInput.providerThread.nativeMetadata,
                  cursorStoreCwd: opened.storeCwd,
                },
                providerSessionId: input.providerSessionId,
                status: "idle" as const,
                updatedAt: now,
              };
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterResumeThreadError({
                      driver: CursorAgentSdk.CURSOR_PROVIDER,
                      providerSessionId: input.providerSessionId,
                      providerThreadId: threadInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          nativeTurnKept: Effect.fn("CursorAdapter.nativeTurnKept")(
            function* (keptInput: {
              readonly providerThread: OrchestrationV2ProviderThread;
              readonly nativeTurnId: string;
            }) {
              // This session still holds the stopped request and replays it on the next turn itself.
              const interrupted = yield* Ref.get(interruptedPrompt);
              if (
                interrupted?.runId === keptInput.nativeTurnId &&
                interrupted.agent === nativeThreadId(keptInput.providerThread)
              )
                return true;
              const agent = yield* openAgent({
                operation: "resume",
                agentId: nativeThreadId(keptInput.providerThread),
                storeCwd: keptInput.providerThread.nativeMetadata?.cursorStoreCwd,
                threadId: keptInput.providerThread.appThreadId ?? input.threadId,
                modelSelection: input.modelSelection,
                runtimePolicy: input.runtimePolicy,
              });
              if (agent.session.runCheckpointed === undefined) return true;
              return yield* agent.session.runCheckpointed(keptInput.nativeTurnId);
            },
            (effect, keptInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                      driver: CursorAgentSdk.CURSOR_PROVIDER,
                      providerThreadId: keptInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          startTurn,
          resumeTurn: (input) => startTurn(ProviderAdapter.resumeTurnInput(input)),
          compactThread: (turnInput) =>
            startTurn({
              ...turnInput,
              message: { ...turnInput.message, text: "/compress" },
            }),
          steerTurn: Effect.fn("CursorAdapter.steerTurn")(
            function* (turnInput: ProviderAdapter.ProviderAdapterSteerInput) {
              const context = yield* Ref.get(activeTurn);
              if (
                context === null ||
                context.finalized ||
                context.providerTurnId !== turnInput.providerTurnId
              ) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  detail: `Grok Build provider turn ${turnInput.providerTurnId} is not active.`,
                });
              }
              // The live run already has the runtime instructions from startTurn.
              const text = yield* providerMessageTextWithAttachmentPaths({
                text: yield* resolveCursorSkillText(
                  turnInput.message.text,
                  context.input.runtimePolicy.cwd ?? undefined,
                ),
                attachments: turnInput.message.attachments,
                resolveAttachmentPath: host.resolveAttachmentPath,
                resolveExtractedTextPath: host.resolveExtractedTextPath,
              });
              if (text.trim().length === 0) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  detail: "Grok Build steer requires non-empty text.",
                });
              }
              const images = yield* readImages(turnInput.message.attachments);
              // The agent answers a steer with new steps in the same run.
              context.answerPasses = 0;
              const outcome =
                context.run.steer === undefined
                  ? "revert_to_followup"
                  : yield* context.run.steer(text, images);
              if (outcome === "complete_delivered") {
                yield* emitProviderEvent({
                  type: "steer.updated",
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  threadId: turnInput.threadId,
                  runId: turnInput.runId,
                  messageId: turnInput.message.messageId,
                  status: "completed",
                });
                return;
              }
              if (context.interrupted) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  detail: "Grok Build steer was interrupted before the run could take it.",
                });
              }
              return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                providerThreadId: turnInput.providerThread.id,
                providerTurnId: turnInput.providerTurnId,
              });
            },
            (effect, turnInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  cause._tag === "ProviderAdapterSteerDeclinedError"
                    ? cause
                    : new ProviderAdapter.ProviderAdapterSteerRunError({
                        driver: CursorAgentSdk.CURSOR_PROVIDER,
                        providerThreadId: turnInput.providerThread.id,
                        providerTurnId: turnInput.providerTurnId,
                        cause,
                      }),
                ),
              ),
          ),
          awaitBackgroundTasks: Effect.fn("CursorAdapter.awaitBackgroundTasks")(function* ({
            providerThread,
            taskIds,
            awaited,
            needsUserAction,
          }) {
            // Cursor shows the agent a shell's id and its pid; either names it.
            const matched = [...new Set(taskIds)].filter((taskId) => {
              const shell =
                backgroundShells.get(taskId) ??
                [...backgroundShells.values()].find(
                  (shell) => shell.pid !== undefined && String(shell.pid) === taskId,
                );
              if (shell?.providerThreadId !== providerThread.id) return false;
              shell.awaited = awaited;
              shell.needsUserAction = awaited && needsUserAction === true;
              return true;
            });
            if (matched.length > 0) yield* publishBackgroundShells(providerThread.id);
            return { matched };
          }),
          stopTask: ({ providerThread, taskId }) =>
            Effect.sync(() => {
              const shell = backgroundShells.get(taskId);
              if (shell?.providerThreadId === providerThread.id) shell.stop();
            }),
          interruptTurn: Effect.fn("CursorAdapter.interruptTurn")(
            function* (turnInput: ProviderAdapter.ProviderAdapterInterruptInput) {
              const context = yield* Ref.get(activeTurn);
              // A user Stop ends what the agent left running too; a steer leaves it alone.
              if (turnInput.requestRuntimeRestart === true) {
                if (latestRunId !== undefined) stoppedRuns.add(latestRunId);
                yield* stopBackgroundShells(turnInput.providerThread.id);
              }
              if (context === null && turnInput.requestRuntimeRestart === true) {
                // Stop also ends a goal's wait for the work it stopped.
                const waiting = turnInput.providerThread.goal;
                if (waiting?.resumeOnWake === true) {
                  const { resumeOnWake: _, ...goal } = waiting;
                  yield* emitProviderThread(
                    { ...turnInput.providerThread, goal, updatedAt: yield* DateTime.now },
                    true,
                  );
                }
                return;
              }
              if (context?.providerTurnId !== turnInput.providerTurnId) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  detail: `Grok Build provider turn ${turnInput.providerTurnId} is not active.`,
                });
              }
              context.interrupted = true;
              if (turnInput.requestRuntimeRestart !== true && context.goal.pursuing) {
                restartedGoalRuns.add(context.input.runId);
              }
              yield* context.approvals.close;
              yield* context.run.cancel;
              const stopped = yield* Deferred.await(context.completed).pipe(
                Effect.timeoutOption("10 seconds"),
              );
              if (Option.isSome(stopped)) {
                return;
              }
              yield* Effect.logWarning("orchestration-v2.cursor-interrupt-timeout", {
                providerSessionId: input.providerSessionId,
                providerThreadId: turnInput.providerThread.id,
                providerTurnId: turnInput.providerTurnId,
              });
              yield* finalizeTurn({ context, status: "interrupted" });
            },
            (effect, turnInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterInterruptError({
                      driver: CursorAgentSdk.CURSOR_PROVIDER,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId: turnInput.providerTurnId,
                      cause,
                    }),
                ),
              ),
          ),
          respondToRuntimeRequest: approvals.respond,
          readThreadSnapshot: Effect.fn("CursorAdapter.readThreadSnapshot")(
            function* (snapshotInput) {
              const requestedAgentId = nativeThreadId(snapshotInput.providerThread);
              const agent = yield* openAgent({
                operation: "resume",
                agentId: requestedAgentId,
                storeCwd: snapshotInput.providerThread.nativeMetadata?.cursorStoreCwd,
                threadId: snapshotInput.providerThread.appThreadId ?? input.threadId,
                modelSelection: input.modelSelection,
                runtimePolicy: input.runtimePolicy,
              });
              const messages = yield* agent.session.listMessages;
              const now = yield* DateTime.now;
              const threadId = snapshotInput.providerThread.appThreadId ?? input.threadId;
              const projectedMessages: Array<OrchestrationV2ConversationMessage> = messages.flatMap(
                (message) => {
                  const text = textFromAgentMessage(message);
                  if (text.length === 0) {
                    return [];
                  }
                  return [
                    {
                      createdBy: message.type === "user" ? "user" : "agent",
                      creationSource: "provider",
                      id: idAllocator.derive.messageFromProviderItem({
                        driver: CursorAgentSdk.CURSOR_PROVIDER,
                        nativeItemId: message.uuid,
                      }),
                      threadId,
                      runId: null,
                      nodeId: null,
                      role: message.type,
                      text,
                      attachments: [],
                      streaming: false,
                      createdAt: now,
                      updatedAt: now,
                    },
                  ];
                },
              );
              return {
                providerThread: {
                  ...snapshotInput.providerThread,
                  providerSessionId: input.providerSessionId,
                  status: "idle" as const,
                  updatedAt: now,
                },
                messages: projectedMessages,
                runtimeRequests: [],
                providerPayload: {
                  agentId: requestedAgentId,
                  messages,
                },
              };
            },
            (effect, snapshotInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                      driver: CursorAgentSdk.CURSOR_PROVIDER,
                      providerThreadId: snapshotInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          rollbackThread: Effect.fn("CursorAdapter.rollbackThread")(
            function* (rollbackInput: ProviderAdapter.ProviderAdapterRollbackThreadInput) {
              const current = yield* Ref.get(activeTurn);
              if (current !== null) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  detail: `Cannot roll back Grok Build provider thread ${rollbackInput.providerThread.id} while turn ${current.providerTurnId} is active.`,
                });
              }
              const threadId = rollbackInput.providerThread.appThreadId ?? input.threadId;
              const { target } = rollbackInput;
              // The kept turns may predate a compaction, so the instructions are sent again.
              const forgetConversation = (agent: string) =>
                Effect.all([
                  forgetInstructions(agent),
                  Ref.set(interruptedPrompt, null),
                  Ref.set(resumedAgent, null),
                  // A shell the discarded runs left running must not wake the rewound thread.
                  stopBackgroundShells(rollbackInput.providerThread.id),
                ]);
              const now = yield* DateTime.now;
              const keptRunId =
                target.type === "provider_turn"
                  ? nativeRunAt(target.providerTurn, rollbackInput.providerThreadTurns)
                  : undefined;
              // A fork starts after the conversation it copied, which it keeps.
              if (keptRunId != null || rollbackInput.providerThread.forkedFrom !== null) {
                const agent = yield* openAgent({
                  operation: "resume",
                  agentId: nativeThreadId(rollbackInput.providerThread),
                  storeCwd: rollbackInput.providerThread.nativeMetadata?.cursorStoreCwd,
                  threadId,
                  modelSelection: input.modelSelection,
                  runtimePolicy: input.runtimePolicy,
                });
                if (agent.session.rewindAfterRun === undefined) {
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CursorAgentSdk.CURSOR_PROVIDER,
                    detail: "This Cursor SDK session cannot rewind its conversation.",
                  });
                }
                if (yield* agent.session.rewindAfterRun(keptRunId ?? null)) {
                  const previousGoal = rollbackInput.providerThread.goal ?? null;
                  const goal =
                    agent.session.readGoal === undefined
                      ? previousGoal
                      : yield* agent.session.readGoal.pipe(
                          Effect.map((native) => idleGoal(native, previousGoal)),
                          // The conversation is already rewound; the next turn reads the goal again.
                          Effect.orElseSucceed(() => null),
                        );
                  yield* forgetConversation(agent.nativeThreadId);
                  yield* agent.session.close.pipe(Effect.ignore);
                  yield* Ref.set(liveAgent, null);
                  return {
                    providerThread: told.save({
                      ...rollbackInput.providerThread,
                      goal,
                      providerSessionId: input.providerSessionId,
                      status: "idle" as const,
                      updatedAt: now,
                    }),
                    messages: [],
                    runtimeRequests: [],
                  };
                }
              }
              // The first run starts without a checkpoint, so there is nothing to rewind onto.
              const opened = yield* openAgent({
                operation: "create",
                threadId,
                modelSelection: input.modelSelection,
                runtimePolicy: input.runtimePolicy,
              });
              yield* forgetConversation(opened.nativeThreadId);
              return {
                providerThread: told.save({
                  ...rollbackInput.providerThread,
                  providerSessionId: input.providerSessionId,
                  nativeThreadRef: {
                    driver: CursorAgentSdk.CURSOR_PROVIDER,
                    nativeId: opened.nativeThreadId,
                    strength: "strong" as const,
                  },
                  nativeConversationHeadRef: null,
                  goal: null,
                  nativeMetadata: {
                    ...rollbackInput.providerThread.nativeMetadata,
                    cursorStoreCwd: opened.storeCwd,
                  },
                  status: "idle" as const,
                  updatedAt: now,
                }),
                messages: [],
                runtimeRequests: [],
              };
            },
            (effect, rollbackInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterRollbackThreadError({
                      driver: CursorAgentSdk.CURSOR_PROVIDER,
                      providerThreadId: rollbackInput.providerThread.id,
                      checkpointId: rollbackInput.target.checkpointId,
                      cause,
                    }),
                ),
              ),
          ),
          forkThread: Effect.fn("CursorAdapter.forkThread")(
            function* (forkInput: ProviderAdapter.ProviderAdapterForkThreadInput) {
              const source = forkInput.sourceProviderThread;
              const agentId = nativeThreadId(source);
              // Without a boundary, the copy could take in turns after the one forked from.
              const sourceTurns = (forkInput.sourceProviderTurns ?? []).filter(
                (turn) => turn.providerThreadId === source.id,
              );
              const boundary = sourceTurns.find((turn) => turn.id === forkInput.providerTurnId);
              const afterRunId =
                boundary === undefined
                  ? undefined
                  : (nativeRunAt(boundary, sourceTurns) ??
                    (source.forkedFrom === null ? undefined : null));
              if (afterRunId === undefined) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  detail: "The turn to fork from has no Grok Build run id",
                });
              }
              const runtimePolicy = forkInput.runtimePolicy ?? input.runtimePolicy;
              const opened = yield* openAgent({
                operation: "create",
                forkFrom: {
                  agentId,
                  storeCwd:
                    source.nativeMetadata?.cursorStoreCwd ?? runtimePolicy.cwd ?? process.cwd(),
                  afterRunId,
                },
                threadId: forkInput.targetThreadId,
                modelSelection: forkInput.modelSelection ?? input.modelSelection,
                runtimePolicy,
                reportLaunch: true,
              });
              return makeProviderThread({
                idAllocator,
                providerInstanceId: adapterOptions.instanceId,
                appThreadId: forkInput.targetThreadId,
                providerSessionId: input.providerSessionId,
                nativeThreadId: opened.nativeThreadId,
                storeCwd: opened.storeCwd,
                ownerNodeId: forkInput.ownerNodeId ?? null,
                forkedFrom: {
                  providerThreadId: source.id,
                  ...(forkInput.providerTurnId === undefined
                    ? {}
                    : { providerTurnId: forkInput.providerTurnId }),
                },
                now: yield* DateTime.now,
              });
            },
            (effect, forkInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterForkThreadError({
                      driver: CursorAgentSdk.CURSOR_PROVIDER,
                      providerThreadId: forkInput.sourceProviderThread.id,
                      // The fallback notice shows this text to the user.
                      cause:
                        CursorAgentSdk.isCursorAgentSdkRunnerError(cause) &&
                        cause.cause instanceof Error
                          ? cause.cause.message
                          : cause,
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
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        ),
    ),
  });
});

export type CursorAdapterDriverEnv =
  | CursorAgentSdk.CursorAgentSdkRunner
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost;
