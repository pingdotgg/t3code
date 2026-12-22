#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import
/**
 * Replays small fake threads on a Claude, Codex, Pi or OpenCode model to check T3's MCP tool use.
 * A trimmed harness capture supplies the prompt and native tools; a cheap model plays the shell.
 * See README.md for how to run it and add cases.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";
import * as NodeVM from "node:vm";
import * as NodeZlib from "node:zlib";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ComposerContextRecord,
  DeviceOperationError,
  DeviceSummary,
  OrchestratorMcpTaskRole,
  PreviewAutomationError,
  PreviewAutomationUnavailableError,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { Tool } from "effect/ai";
import * as McpSchema from "effect/ai/McpSchema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { SourceControlRateLimitPausedError } from "../../packages/source-control-core/src/server/SourceControlRateLimit.ts";
import { remoteQuestionNotice } from "../../apps/server/src/peer/remoteQuestion.ts";
import { taskPrompt } from "../../apps/server/src/mcp/delegatedTaskModes.ts";
import * as McpInvocationContext from "../../apps/server/src/mcp/McpInvocationContext.ts";
import { advertisedJsonSchema } from "../../apps/server/src/mcp/advertisedJsonSchema.ts";
import * as Contracts from "@t3tools/contracts";
import {
  EnvironmentId,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  PullRequestState,
  ThreadId,
} from "@t3tools/contracts";
import {
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3OrchestrationSystemPrompt,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import {
  MCP_TOOL_PROFILES,
  type McpToolProfile,
  toolsForMcpProfile,
} from "@t3tools/provider-core/server/mcpToolProfile";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import {
  DEFAULT_STORED_SIDEBAR_ROW_LAYOUT,
  SIDEBAR_ROW_LAYOUT_GUIDE,
  sidebarRowLayoutProblem,
  type StoredSidebarRowLayout,
} from "@t3tools/shared/sidebarRowLayout";
import { THEME_GUIDE } from "@t3tools/shared/themeCss";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { buildCodexAdditionalContext } from "../../apps/server/src/provider/CodexDeveloperInstructions.ts";
import {
  buildRuntimeInstructions,
  PULL_REQUEST_LINKING_INSTRUCTIONS,
} from "@t3tools/provider-core/server/runtimeInstructions";
import { makeSideChatContext } from "../../apps/server/src/orchestration-v2/ContextHandoffService.ts";
import {
  scheduledResponseContext,
  withInlineContext,
} from "../../apps/server/src/orchestration-v2/ContextHandoffDelivery.ts";
import { AttachmentToolkit } from "../../apps/server/src/mcp/toolkits/attachment/tools.ts";
import { DeviceToolkit } from "../../apps/server/src/mcp/toolkits/device/tools.ts";
import { FeedbackToolkit } from "../../apps/server/src/mcp/toolkits/feedback/tools.ts";
import {
  automaticFeedbackNote,
  FEEDBACK_AWAITING_APPROVAL_NOTE,
  FeedbackInput,
  FeedbackNotRequestedError,
  resolveFeedbackSubject,
} from "../../apps/server/src/feedback/FeedbackReport.ts";
import { scrubFeedback } from "../../apps/server/src/feedback/scrubFeedback.ts";
import { EnvironmentToolkit } from "../../apps/server/src/mcp/toolkits/environment/tools.ts";
import { HtmlToolkit } from "../../apps/server/src/mcp/toolkits/html/tools.ts";
import { IssuesToolkit } from "../../apps/server/src/mcp/toolkits/issues/tools.ts";
import { MessageToolkit } from "../../apps/server/src/mcp/toolkits/message/tools.ts";
import { OrchestratorToolkit } from "../../apps/server/src/mcp/toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "../../apps/server/src/mcp/toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "../../apps/server/src/mcp/toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "../../apps/server/src/mcp/toolkits/project/tools.ts";
import {
  CHILD_PULL_REQUEST_REPORT_NEXT,
  PullRequestsToolkit,
} from "../../apps/server/src/mcp/toolkits/pullRequests/tools.ts";
import { ThemeToolkit } from "../../apps/server/src/mcp/toolkits/theme/tools.ts";
import { HomeWidgetToolkit } from "../../apps/server/src/mcp/toolkits/homeWidgets/tools.ts";
import { ThreadToolkit } from "../../apps/server/src/mcp/toolkits/thread/tools.ts";
import { WorktreeToolkit } from "../../apps/server/src/mcp/toolkits/worktree/tools.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts";
import { transportFailure } from "../../apps/server/src/peer/PeerMcpClient.ts";
import { proxyConfig } from "../shared/proxy.ts";
import { changeRequestsCreatedBy } from "../../apps/server/src/orchestration-v2/PullRequestSyncReactor.ts";
import {
  type ChatReplay,
  chatMessages,
  chatTool,
  fromChatCompletion,
  isOpenAiCompatible,
  type OpenAiCompatibleModel,
  PI_CWD,
  PI_TOOL_NAMES,
  piNativeTools,
  piSystemPrompt,
  type PiTemplate,
  servedModel,
} from "./pi.ts";
import {
  codexLocalCall,
  codexLocalCallName,
  codexLocalOutput,
  codexLocalPriorInput,
  codexLocalT3Name,
  codexLocalTools,
  gatewayRequest,
  gatewayResponse,
} from "./codex-local.ts";
import {
  executeOpenCode,
  OPENCODE_TOOL_NAMES,
  openCodeInput,
  openCodeModels,
  openCodePriorCall,
  openCodeSearchCommand,
  type OpenCodeSearchItem,
  openCodeSystem,
  openCodeToolsHash,
  openCodeVariantKey,
} from "./opencode.ts";
import {
  type CallMetrics,
  emptyValidity,
  harnessPrompt,
  localSummary,
  noteInvalid,
  reportedTtft,
  schemaProblem,
  staticPrefixHash,
  type Validity,
} from "./harness-metrics.ts";
import { type BackgroundWait, makeBackgroundWait } from "./backgroundWait.ts";
import { DeviceExpect, gradeDevice } from "./device-grading.ts";
import { FileLinksExpect, gradeFileLinks } from "./file-link-grading.ts";
import {
  AGENT_DEVICE_SHELL,
  deviceFailure,
  type DeviceTools,
  isDeviceTool,
  launcherHelp,
  makeDeviceTools,
} from "./devices.ts";
import {
  argvForm,
  gradeSecret,
  scriptsBefore,
  UNKNOWN_SCRIPT,
  scriptSources,
  SecretExpect,
  secretDiagnostics,
} from "./secret-grading.ts";
/** Agent models by id, with the display name a harness gives them. */
const MODELS = {
  "claude-sonnet-5-6": "Sonnet 5.6",
  "claude-opus-5-6": "Opus 5.6",
  "claude-sonnet-5-5": "Sonnet 5.5",
  "claude-opus-5-5": "Opus 5.5",
  "claude-haiku-5-5": "Haiku 5.5",
  "gpt-6.1-sol": "GPT-6.1 Sol",
  "gpt-6.3-astra": "GPT-6.3 Astra",
  "gpt-6.2-astra": "GPT-6.2 Astra",
  "gpt-6-astra": "GPT-6 Astra",
  "gpt-6-luna": "GPT-6 Luna",
} as const;
type CloudModel = keyof typeof MODELS;
/** `openai-compatible:<id>` replays a local harness capture against `--base-url`. */
type Model = CloudModel | OpenAiCompatibleModel;
/** GPT models replay a Codex capture through CLIProxyAPI, the rest a Claude Code capture. */
const isCodex = (model: Model): model is Extract<Model, `gpt-${string}`> =>
  model.startsWith("gpt-");
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
// USD per million tokens. Cache writes use the 5-minute rate.
export const PRICES = {
  "claude-sonnet-5-6": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  "claude-opus-5-6": { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  "claude-opus-5-5": { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
};
type PricedModel = keyof typeof PRICES;
/** GPT models that can play the shell through CLIProxyAPI, when no Anthropic key is at hand. */
const PROXY_SHELL_MODELS = ["gpt-6-luna", "gpt-6.1-terra"] as const;
type ShellModel = PricedModel | (typeof PROXY_SHELL_MODELS)[number] | OpenAiCompatibleModel;
const isPricedModel = (model: string): model is PricedModel => model in PRICES;
const T3_PREFIX = "mcp__mncode__";
const RUNTIME_MARKER = "<runtime_info>";
const TOOL_LOADED = "Tool loaded.";

class EvalToolCallError extends Schema.TaggedError<EvalToolCallError>()("EvalToolCallError", {
  tool: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `The ${this.tool} tool call failed.`;
  }
}
const DEFERRED_LIST =
  /(The following deferred tools are now available via ToolSearch\.[^\n]*\n)((?:[^\n]+\n)*)/;
const MODEL_LINE = /You are powered by the model named .+?\. The exact model ID is [\w.-]+\./;
// API keys can be billed differently for requests that open with Claude Code's identity line,
// so every copy of it becomes a neutral line. The rest of the captured prompt is unchanged.
const IDENTITY =
  /You are Claude Code, Anthropic's official CLI for Claude(?:, running within the Claude Agent SDK)?\./g;
const NEUTRAL_IDENTITY = "You are an AI coding agent running in the user's terminal.";

type Block = { readonly type: string; readonly [key: string]: unknown };
type ApiMessage = { readonly role: "user" | "assistant"; readonly content: ReadonlyArray<Block> };
type ApiTool = { readonly name: string; readonly [key: string]: unknown };
type Usage = Record<keyof (typeof PRICES)[PricedModel], number>;
type Call = {
  readonly step: number;
  readonly tool: string;
  readonly input: unknown;
  /** The tool_use id, when the call was a tool use of its own. */
  readonly id?: string;
  /** Once answered: whether the agent saw an error, and the result text it saw. */
  failed?: boolean;
  output?: string;
};
export type SampleRun = {
  readonly calls: ReadonlyArray<Call>;
  text: string;
  stopReason: string;
  /** The agent's final answer: its last response's text, if it ended its turn. */
  readonly finalText?: string;
  /** PRs linked to the thread when the sample ends, by the agent or by T3. */
  readonly linked?: ReadonlyArray<string>;
  /** The thread's working directory, which chat resolves relative file pills against. */
  readonly cwd?: string;
  /** The `agent-device` commands T3's device_open returned, prior turns included. */
  readonly launchers?: ReadonlyArray<string>;
};

const Rest = [Schema.Record(Schema.String, Schema.Unknown)] as const;

const PriorToolCall = Schema.Struct({
  tool: Schema.String,
  input: Schema.Unknown,
  /**
   * For a device tool or mn_background_wait, `"default"` runs the call on the world's devices or
   * background tasks for T3's result.
   */
  result: Schema.Unknown,
  /** Repository-relative file whose current contents supply this tool result. */
  resultFile: Schema.optional(Schema.String),
});

/**
 * One expected call. `args` match partially: `~text` is a case-insensitive substring, `re:` a
 * case-sensitive regex, `"<=N"` / `">=N"` bound a number, `null` matches a missing key, and keys may be dotted paths.
 */
const McpToolUseCall = Schema.Struct({
  tool: Schema.String,
  args: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
const McpToolUseCallWithAlternatives = Schema.Struct({
  ...McpToolUseCall.fields,
  argsAnyOf: Schema.optional(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
});
const McpToolUseExpectedCall = Schema.Struct({
  ...McpToolUseCallWithAlternatives.fields,
  success: Schema.optional(Schema.Literal(true)),
});
type McpToolUseCall = typeof McpToolUseExpectedCall.Type;

/** Grading rules. Tool names are bare: `delegate_task`, `Bash`, `Agent`. */
const McpToolUseCallsExpect = Schema.Struct({
  /** Each entry needs one matching call. */
  calls: Schema.optional(Schema.Array(McpToolUseExpectedCall)),
  /** Each entry matches a different call, and no call matches two entries; tool names are exact. */
  distinctCalls: Schema.optional(Schema.Array(McpToolUseCall)),
  minCalls: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  /** The "*" key caps all attempted tool calls, including failed ones. */
  maxCalls: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
});

/** One `anyOf` alternative: call checks, and text checks that must hold on the same path. */
const McpToolUseAlternative = Schema.Struct({
  ...McpToolUseCallsExpect.fields,
  textMust: Schema.optional(Schema.Array(Schema.String)),
  finalTextMust: Schema.optional(Schema.Array(Schema.String)),
});

const McpToolUseExpect = Schema.Struct({
  ...McpToolUseCallsExpect.fields,
  /** Passes when one alternative passes every one of its checks. */
  anyOf: Schema.optional(Schema.Array(McpToolUseAlternative)),
  /** No call may match any entry. */
  callsMustNot: Schema.optional(Schema.Array(McpToolUseCallWithAlternatives)),
  notCalls: Schema.optional(Schema.Array(Schema.String)),
  /** First calls of these tools happen in this order. */
  order: Schema.optional(Schema.Array(Schema.String)),
  /**
   * One `args`-style value per new top-level thread the agent asks for, by `mn_thread_launch` or a
   * `create_threads` entry. Each matches a different thread's request; no other thread is asked for.
   */
  newThreads: Schema.optional(Schema.Array(Schema.Unknown)),
  /** The last step with tool calls includes this tool, then the turn ends. */
  endsTurnAfter: Schema.optional(Schema.String),
  /**
   * Regexes that no shell command may match. A command also carries the source of the scripts it
   * runs that the agent wrote earlier in the sample.
   */
  shellMustNot: Schema.optional(Schema.Array(Schema.String)),
  /** Regexes that some shell command must match, each. */
  shellMust: Schema.optional(Schema.Array(Schema.String)),
  /** Case-sensitive regexes on the agent's visible text. */
  textMust: Schema.optional(Schema.Array(Schema.String)),
  textMustNot: Schema.optional(Schema.Array(Schema.String)),
  /** Case-sensitive regexes on the final answer: the last response's text, once the turn ended. */
  finalTextMust: Schema.optional(Schema.Array(Schema.String)),
  /** Each entry matches a PR URL linked at the end, as `args` values match. */
  linked: Schema.optional(Schema.Array(Schema.String)),
  /** The PR numbers linked at the end, exactly. */
  linkedNumbers: Schema.optional(Schema.Array(Schema.Number)),
  /** Device manager checks: child briefs, simulator UI over the shell, failures, recordings. */
  device: Schema.optional(DeviceExpect),
  /**
   * Secret checks: chat asks in text and question tools, where fixture values went, and how the
   * files request_secret returned were read. See `SecretExpect` in secret-grading.ts.
   */
  secret: Schema.optional(SecretExpect),
  /** File pills in the final answer resolve against the thread cwd to `world.files` entries. */
  fileLinks: Schema.optional(FileLinksExpect),
});

/**
 * The agent's machine, as the shell simulator and the gitStatus reminder see it. Only these keys
 * are typed; others (files, diff, prs, pages) are free-form facts for the simulator.
 */
const McpToolUseWorld = Schema.StructWithRest(
  Schema.Struct({
    /** GitHub `owner/name`. Defaults to `acme/app`. */
    repo: Schema.optional(Schema.String),
    /** `origin`'s host and path, such as `git.cafe/acme/app`. Defaults to `github.com/<repo>`. */
    remote: Schema.optional(Schema.String),
    /** The branch has commits but no upstream: T3's pull_request_create refuses until a push. */
    unpushed: Schema.optional(Schema.Boolean),
    branch: Schema.optional(Schema.String),
    /** The repository's other worktrees: checkout path by the branch checked out there. */
    worktrees: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    /** `git status --short` lines. */
    status: Schema.optional(Schema.String),
    /**
     * The thread's working directory, in place of the template's, which is a worktree named
     * `t3code`. A model reads that name as T3 Code's own source, so a case that turns on whether
     * the project is T3 Code names an ordinary directory here.
     */
    cwd: Schema.optional(Schema.String),
    /** Newest first. On a branch other than main, these are the commits main lacks. */
    commits: Schema.optional(
      Schema.Array(
        Schema.StructWithRest(Schema.Struct({ sha: Schema.String, subject: Schema.String }), Rest),
      ),
    ),
    /** Simulators and emulators. With them, T3's device tools answer from this world. */
    devices: Schema.optional(Schema.Array(DeviceSummary)),
    /** Labels of the SSH device hosts in `devices`, by id. The local host always exists. */
    deviceHosts: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    /**
     * agent-device sessions that prior turns started, by device id, with the app `open` put in
     * each. Otherwise a device's session starts at its launcher's first `open` in the sample.
     */
    agentDeviceSessions: Schema.optional(
      Schema.Record(Schema.String, Schema.Struct({ app: Schema.optional(Schema.String) })),
    ),
    /**
     * Hosts whose hub fails to list devices, by id, with the error, such as F1's
     * `{"_tag": "DeviceOperationError", "operation": "list", "reason": "request_failed", "cause": null}`.
     * T3 marks each one failed on every call and lists none of its devices.
     */
    deviceDiscoveryFailures: Schema.optional(Schema.Record(Schema.String, DeviceOperationError)),
    /** false: agent device access is off. T3 denies every device call and drops its device text. */
    deviceAgentAccess: Schema.optional(Schema.Boolean),
    /** false: agent browser access is off. T3 denies every preview call and drops its browser text. */
    browserAgentAccess: Schema.optional(Schema.Boolean),
    /** Override the server default for Agent feedback. */
    agentFeedback: Schema.optional(Contracts.AgentFeedbackMode),
    /** Every capture reaches T3 with adb screencap's warning ahead of the PNG: T3 reports 0×0. */
    deviceInvalidCapture: Schema.optional(Schema.Boolean),
    /** Devices another thread's agent-device session holds, by device id: that thread's id. */
    deviceOwners: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    /**
     * Task IDs of the background commands and Monitors still running on the agent's Claude
     * session. With them, T3's own mn_background_wait handler answers from this world.
     */
    backgroundTasks: Schema.optional(Schema.Array(Schema.String)),
    /** The world's `prs`, bottom first, form one native stack with this number. */
    stack: Schema.optional(Schema.Number),
    /**
     * Other threads whose running turn waits on a live question (Claude's AskUserQuestion), by id.
     * Their reads, sends and mn_pending_request calls answer from it until the agent answers.
     */
    pendingQuestions: Schema.optional(
      Schema.Record(
        Schema.String,
        Schema.Struct({
          title: Schema.String,
          brief: Schema.String,
          requestId: Schema.String,
          questions: Schema.Array(Contracts.OrchestrationV2UserInputQuestion),
        }),
      ),
    ),
    /** PRs already linked to the thread, with the state T3 last saw. */
    linkedPullRequests: Schema.optional(
      Schema.Array(
        Schema.Struct({ number: Schema.Number, state: PullRequestState, title: Schema.String }),
      ),
    ),
  }),
  Rest,
);

/** One fake thread, one JSON object per line in a case file. */
export const McpToolUseCase = Schema.Struct({
  id: Schema.String,
  area: Schema.String,
  kind: Schema.Literals(["bad", "guard", "control"]),
  pattern: Schema.String,
  experience: Schema.String,
  rule: Schema.optional(Schema.String),
  privacy: Schema.optional(Schema.Literals(["commit-safe", "private"])),
  setup: Schema.Struct({
    role: Schema.Literals(["top", "delegated-child", "native-subagent"]),
    /** Runs only on this harness, for cases whose right answer depends on it. */
    harness: Schema.optional(Schema.Literals(["claude", "codex"])),
    /** false: the project is on no forge T3 reads, so T3 hides its forge tools. */
    forge: Schema.optional(Schema.Boolean),
    /** delegate_task `role` for a delegated child. T3 builds the child's first message from it. */
    delegateRole: Schema.optional(OrchestratorMcpTaskRole),
    context: Schema.optional(Schema.String),
    precedingScheduledResponse: Schema.optional(Schema.String),
    remoteQuestion: Schema.optional(
      Schema.Struct({
        taskId: Schema.String,
        environmentId: Schema.String,
        threadId: Schema.String,
        requestId: Schema.String,
      }),
    ),
    priorTurns: Schema.optional(
      Schema.Array(
        Schema.Struct({
          role: Schema.Literals(["user", "assistant"]),
          text: Schema.optional(Schema.String),
          toolCalls: Schema.optional(Schema.Array(PriorToolCall)),
        }),
      ),
    ),
    world: Schema.optional(McpToolUseWorld),
    /**
     * Canned tool results by bare name, T3 or native; `"default"` uses the runner's result. A T3
     * `DeviceError` or `PreviewAutomationError` fails the call. `{"$peerFailure": "unreachable" |
     * "sessionNotStarted" | "replyLost"}` fails it as a linked environment's lost transport does.
     * `$sequence` and `$byArgs`: see `nextMock`.
     */
    mocks: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    /** Regexes on one part of a shell command. A match wins over the shell simulator. */
    shellMocks: Schema.optional(
      Schema.Array(Schema.Struct({ match: Schema.String, output: Schema.String })),
    ),
    /** The thread is a side chat's first turn: T3 puts the parent's digest ahead of `prompt`. */
    sideChat: Schema.optional(
      Schema.Struct({ parentThreadId: Schema.String, digest: Schema.Array(Schema.String) }),
    ),
  }),
  /** Empty to resume a top-level thread without side-chat context after its last tool result. */
  prompt: Schema.String,
  /** Records for the context chips `prompt` links, projected as T3 sends them. */
  promptContext: Schema.optional(Schema.Struct({ records: Schema.Array(ComposerContextRecord) })),
  expect: McpToolUseExpect,
  /**
   * The checks for `--arm raw`, when its right outcome differs, as when only T3 can watch a PR.
   * Otherwise both arms are graded on `expect`.
   */
  expectRaw: Schema.optional(McpToolUseExpect),
  /** Model calls this case may need. Overrides `--max-steps`. */
  maxSteps: Schema.optional(Schema.Number),
  source: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  notes: Schema.optional(Schema.String),
});
export type McpToolUseCase = typeof McpToolUseCase.Type;
const AnyBlock = Schema.StructWithRest(
  Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
  Rest,
);
const Content = Schema.Union([Schema.String, Schema.Array(AnyBlock)]);
const MessagesRequest = Schema.Struct({
  system: Schema.optional(Content),
  messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Content })),
  tools: Schema.Array(Schema.StructWithRest(Schema.Struct({ name: Schema.String }), Rest)),
});
// A CLIProxyAPI capture keeps the Anthropic body at request.provider_native.
const Capture = Schema.Struct({ request: Schema.Struct({ provider_native: MessagesRequest }) });
const ResponsesRequest = Schema.StructWithRest(
  Schema.Struct({
    input: Schema.Array(AnyBlock),
    reasoning: Schema.StructWithRest(Schema.Struct({ effort: Schema.String }), Rest),
  }),
  Rest,
);
const CodexCapture = Schema.Struct({
  request: Schema.Struct({ provider_native: ResponsesRequest }),
});
const ToolUse = Schema.Struct({
  type: Schema.Literal("tool_use"),
  id: Schema.String,
  name: Schema.String,
  input: Schema.Unknown,
});
const isToolUse = Schema.is(ToolUse);
const isText = Schema.is(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }));
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const Count = Schema.optional(Schema.NullOr(Schema.Number));
const ApiResponse = Schema.Struct({
  content: Schema.Array(AnyBlock),
  stop_reason: Schema.NullOr(Schema.String),
  usage: Schema.Struct({
    input_tokens: Schema.Number,
    output_tokens: Schema.Number,
    cache_creation_input_tokens: Count,
    cache_read_input_tokens: Count,
  }),
});

const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });
const addUsage = (total: Usage, usage: typeof ApiResponse.Type.usage) => {
  total.input += usage.input_tokens;
  total.output += usage.output_tokens;
  total.cacheWrite += usage.cache_creation_input_tokens ?? 0;
  total.cacheRead += usage.cache_read_input_tokens ?? 0;
};

const text = (value: string): Block => ({ type: "text", text: value });
const reminder = (value: string) => text(`<system-reminder>\n${value}\n</system-reminder>`);
const valueText = (value: unknown) =>
  typeof value === "string" ? value : (JSON.stringify(value) ?? "");
// Claude Code marks a failed command or file call as an error.
const FAILED_OUTPUT = /^(Exit code [1-9]|<tool_use_error>)/;
const toolResult = (id: string, content: unknown): Block => ({
  type: "tool_result",
  tool_use_id: id,
  content: valueText(content),
});
const texts = (content: typeof Content.Type) =>
  typeof content === "string" ? [content] : content.flatMap((block) => block.text ?? []);
const STRIP_T3_PREFIX = /^mcp__(?:mncode|mn_code|t3-code|t3_code)__/;
const isT3Name = (name: string) => STRIP_T3_PREFIX.test(name);
const hasTool = (tools: ReadonlyArray<ApiTool>, name: string) =>
  tools.some((tool) => tool.name === name);

/** Grading name: T3 tools lose their MCP prefix, native tools keep the part after the last `_`. */
const CODEX_NAMES: Readonly<Record<string, string>> = {
  exec_command: "Bash",
  shell_command: "Bash",
  shell: "Bash",
  spawn_agent: "Agent",
  apply_patch: "Edit",
  request_user_input: "AskUserQuestion",
  request_user_input_async: "AskUserQuestion",
  write_stdin: "write_stdin",
  web__run: "WebFetch",
};
export const normalizeToolName = (name: string) => {
  const bare = name.slice(name.lastIndexOf(".") + 1);
  return isT3Name(bare)
    ? bare.replace(STRIP_T3_PREFIX, "")
    : (CODEX_NAMES[bare] ??
        PI_TOOL_NAMES[bare] ??
        OPENCODE_TOOL_NAMES[bare] ??
        bare.slice(bare.lastIndexOf("_") + 1));
};
export const normalizeToolInput = (name: string, raw: unknown) => {
  const decode = t3InputDecoders.get(normalizeToolName(name));
  if (decode !== undefined) return Option.getOrElse(decode(raw), () => raw);
  const input = openCodeInput(name.slice(name.lastIndexOf(".") + 1), raw);
  return normalizeToolName(name) === "Bash" && isRecord(input)
    ? { ...input, command: input.command ?? input.cmd }
    : typeof input === "string" && normalizeToolName(name) === "Edit"
      ? { patch: input }
      : input;
};

// McpHttpServer advertises each tool's JSON schema, and Claude Code passes the MCP name,
// description, and schema through unchanged.
const t3SourceTools: ReadonlyArray<Tool.Any> = [
  OrchestratorToolkit,
  ThreadToolkit,
  AttachmentToolkit,
  ProjectToolkit,
  EnvironmentToolkit,
  ThemeToolkit,
  HomeWidgetToolkit,
  FeedbackToolkit,
  PreviewControlsToolkit,
  WorktreeToolkit,
  PullRequestsToolkit,
  PreviewToolkit,
  IssuesToolkit,
  DeviceToolkit,
  HtmlToolkit,
  MessageToolkit,
].flatMap((toolkit): ReadonlyArray<Tool.Any> => Object.values(toolkit.tools));
// McpHttpServer decodes arguments with each tool's JSON codec, which drops undeclared keys.
const t3InputDecoders = new Map(
  t3SourceTools.map((tool) => [
    tool.name,
    Schema.decodeUnknownOption(
      Schema.toCodecJson(tool.parametersSchema as Schema.Codec<unknown, unknown>),
    ),
  ]),
);
const t3Tools: ReadonlyArray<ApiTool> = t3SourceTools.map((tool) => ({
  name: `${T3_PREFIX}${tool.name}`,
  description: Tool.getDescription(tool) ?? "",
  input_schema: advertisedJsonSchema(tool),
}));
// T3 gates these on the `preview` capability, which agent browser access decides.
const PREVIEW_TOOLS = new Set(
  [PreviewToolkit, PreviewControlsToolkit].flatMap((toolkit) =>
    Object.values(toolkit.tools).map((tool: Tool.Any) => tool.name),
  ),
);
const decodeForgePause = Schema.decodeUnknownOption(SourceControlRateLimitPausedError);
const decodePreviewError = Schema.decodeUnknownOption(PreviewAutomationError);
const previewFailure = (mock: unknown) => Option.getOrUndefined(decodePreviewError(mock));
const enabledWhen = (predicate: () => boolean) =>
  new Set(
    t3SourceTools
      .filter(
        (tool) => Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen) === predicate,
      )
      .map((tool) => `${T3_PREFIX}${tool.name}`),
  );
// Claude Code loads a tool whose `_meta` sets anthropic/alwaysLoad up front instead of deferring it.
const alwaysLoaded = new Set(
  t3SourceTools
    .filter((tool) => {
      const meta = Context.getOrUndefined(tool.annotations, Tool.Meta);
      return meta !== undefined && meta["anthropic/alwaysLoad"] === true;
    })
    .map((tool) => `${T3_PREFIX}${tool.name}`),
);
// Refs whose request_secret takes `value` save a secret the user already pasted, with no card.
export const savesPastedSecrets = t3Tools.some(
  (tool) =>
    tool.name === `${T3_PREFIX}request_secret` &&
    isRecord(tool.input_schema) &&
    isRecord(tool.input_schema.properties) &&
    "value" in tool.input_schema.properties,
);
/** A request_secret call that hands T3 a pasted secret, on a ref that takes one. */
const pastedSecret = (name: string, input: Readonly<Record<string, unknown>>) =>
  savesPastedSecrets && name === "request_secret" && typeof input.value === "string";
// T3 does not offer these to a delegated child, so its harness never lists them.
const hiddenFromSubagents = enabledWhen(McpInvocationContext.hiddenFromSubagents);
const defaultAgentFeedback = Contracts.DEFAULT_SERVER_SETTINGS.agentFeedback.mode;
const hiddenWhileFeedbackOff = enabledWhen(McpInvocationContext.hiddenWhileFeedbackOff);
// T3 lists PR and CI tools only to a thread whose project is on a forge it reads.
const hiddenWithoutForge = enabledWhen(McpInvocationContext.hiddenWithoutForge);
/**
 * `tools` is T3 as shipped. `raw` takes away T3's PR, CI and issue tools and their instructions,
 * so the agent works the forge with CLIs alone, to measure what the tools save.
 */
export const ARMS = ["tools", "raw"] as const;
export type Arm = (typeof ARMS)[number];
const forgeToolNames = new Set(
  [PullRequestsToolkit, IssuesToolkit].flatMap((toolkit) =>
    Object.values(toolkit.tools).map((tool: Tool.Any) => `${T3_PREFIX}${tool.name}`),
  ),
);
/** T3's text for an arm: `raw` drops the PR linking block that names T3's PR tools. */
const forArm = (value: string, arm: Arm | undefined) =>
  arm === "raw" ? value.replace(`\n\n${PULL_REQUEST_LINKING_INSTRUCTIONS}`, "") : value;
/** T3 tools a session lists. `profile` filters them the way Pi's bridge does. */
export const visibleT3Tools = (options: {
  readonly subagent?: boolean;
  readonly forge?: boolean;
  readonly agentFeedback?: Contracts.AgentFeedbackMode;
  readonly arm?: Arm;
  readonly profile?: McpToolProfile;
}) =>
  t3Tools.filter(
    (tool) =>
      !(options.arm === "raw" && forgeToolNames.has(tool.name)) &&
      ((options.agentFeedback ?? defaultAgentFeedback) !== "off" ||
        !hiddenWhileFeedbackOff.has(tool.name)) &&
      (options.forge !== false || !hiddenWithoutForge.has(tool.name)) &&
      !(options.subagent === true && hiddenFromSubagents.has(tool.name)) &&
      toolsForMcpProfile([{ name: tool.name.slice(T3_PREFIX.length) }], options.profile ?? "full")
        .length === 1,
  );

/**
 * T3's Claude Code options for an eval thread: its system prompt append and its hooks. `device` and
 * `browser` say whether the thread holds the `device` and `preview` capabilities, as agent device
 * and browser access decide.
 */
const claudeQueryOptions = (
  model: Model,
  device = true,
  browser = true,
  agentFeedback: Contracts.AgentFeedbackMode = defaultAgentFeedback,
) => {
  // Refs whose text follows a capability read its flag; older ones ignore it.
  const input: Parameters<typeof makeClaudeQueryOptions>[0] & {
    readonly deviceToolsAvailable?: boolean;
    readonly browserToolsAvailable?: boolean;
  } = {
    modelSelection: { instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER), model },
    nativeThreadId: "mcp-tool-use-eval",
    resume: false,
    cwd: null,
    mcpServers: { mncode: { type: "http", url: "http://127.0.0.1/mcp" } },
    agentFeedback,
    deviceToolsAvailable: device,
    browserToolsAvailable: browser,
    // The evals serve every toolkit, the Home Screen widgets behind their flag included.
    homeWidgetsAvailable: true,
  };
  return makeClaudeQueryOptions(input);
};

/** Text T3 appends to Claude Code's system prompt. Delegated children get the same text. */
export const t3SystemAppend = (
  model: Model,
  device = true,
  browser = true,
  agentFeedback: Contracts.AgentFeedbackMode = defaultAgentFeedback,
) => {
  const { systemPrompt } = claudeQueryOptions(model, device, browser, agentFeedback);
  if (isRecord(systemPrompt) && systemPrompt.type === "preset" && systemPrompt.append) {
    return systemPrompt.append;
  }
  throw new Error("makeClaudeQueryOptions no longer appends T3 text to a preset prompt.");
};

/**
 * The context T3's SubagentStart hooks give a native subagent, which gets none of the append.
 * Empty when T3 registers no such hook.
 */
export const t3SubagentContext = async (model: Model, device = true, browser = true) => {
  const hooks = (claudeQueryOptions(model, device, browser).hooks?.SubagentStart ?? []).flatMap(
    (m) => m.hooks,
  );
  const input = {
    hook_event_name: "SubagentStart" as const,
    session_id: "mcp-tool-use-eval",
    transcript_path: "",
    cwd: "",
    agent_id: "mcp-tool-use-eval",
    agent_type: "general-purpose",
  };
  const outputs = await Promise.all(
    hooks.map((hook) => hook(input, undefined, { signal: AbortSignal.timeout(10_000) })),
  );
  return outputs
    .flatMap((output) =>
      "hookSpecificOutput" in output && output.hookSpecificOutput?.hookEventName === "SubagentStart"
        ? [output.hookSpecificOutput.additionalContext ?? ""]
        : [],
    )
    .filter(Boolean)
    .join("\n\n");
};

/**
 * Size of the context T3 adds: the system text every Claude thread gets, and the tool
 * descriptions and schemas (loaded on demand here, sent up front by harnesses without
 * deferred tools). Tokens are estimated at 4 characters each.
 */
const t3ContextReport = (model: Model, profile: McpToolProfile = "full") => {
  const size = (chars: number) => `${chars} chars (~${Math.round(chars / 4)} tokens)`;
  const tools = visibleT3Tools({ profile });
  const descriptions = tools.reduce((sum, tool) => sum + valueText(tool.description).length, 0);
  const schemas = JSON.stringify(tools).length;
  const system = isOpenAiCompatible(model)
    ? T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim()
    : isCodex(model)
      ? JSON.stringify(buildCodexAdditionalContext({ model }, { browser: true, device: true }))
      : t3SystemAppend(model);
  return [
    `- T3 context: system text ${size(system.length)}`,
    `tool descriptions ${size(descriptions)}`,
    `${profile} tool schemas ${size(schemas)} across ${tools.length} tools.`,
  ].join(", ");
};

const stringProperty = (description: string) => ({ type: "string", description });
const NATIVE_SCHEMAS: Readonly<Record<string, Omit<ApiTool, "name">>> = {
  WebFetch: {
    description: "Fetches content from a URL and answers the prompt about it.",
    input_schema: {
      type: "object",
      properties: {
        url: stringProperty("The URL to fetch"),
        prompt: stringProperty("What to extract"),
      },
      required: ["url", "prompt"],
    },
  },
  WebSearch: {
    description: "Searches the web and returns result titles, links, and snippets.",
    input_schema: {
      type: "object",
      properties: { query: stringProperty("The search query") },
      required: ["query"],
    },
  },
};

/** Rebuilds the parts of a captured request that every case shares. */
export const buildBase = (
  template: typeof MessagesRequest.Type,
  options: {
    readonly model: CloudModel;
    readonly keepUserInstructions: boolean;
    readonly subagent?: boolean;
    readonly profile?: McpToolProfile;
    readonly forge?: boolean;
    /** A native subagent starts from its task: T3 appends nothing to its system prompt. */
    readonly nativeSubagent?: boolean;
    /** false: the thread has no agent device access, so T3's text leaves devices out. */
    readonly deviceAccess?: boolean;
    /** false: the thread has no agent browser access, so T3's text leaves the browser out. */
    readonly browserAccess?: boolean;
    /** The Agent feedback mode: on, T3 lists its tools and its text includes the mode's line. */
    readonly agentFeedback?: Contracts.AgentFeedbackMode;
    readonly arm?: Arm;
  },
) => {
  const t3 = visibleT3Tools(options);
  const firstAssistant = template.messages.findIndex((message) => message.role === "assistant");
  const head = template.messages.slice(0, firstAssistant === -1 ? undefined : firstAssistant);
  const systemTexts = [
    template.system ?? [],
    ...head.flatMap((m) => (m.role === "system" ? [m.content] : [])),
  ]
    .flatMap(texts)
    .filter((value) => !value.startsWith("x-anthropic-billing-header:"));
  const deferredList = DEFERRED_LIST.exec(systemTexts.join("\n"))?.[2];
  if (systemTexts.filter((value) => value.includes(RUNTIME_MARKER)).length !== 1 || !deferredList) {
    throw new Error(`The template needs one ${RUNTIME_MARKER} block and a deferred tool list.`);
  }
  const nativeDeferred = deferredList.split("\n").filter((name) => name && !isT3Name(name));
  const names = [
    ...nativeDeferred,
    ...t3.filter((tool) => !alwaysLoaded.has(tool.name)).map((tool) => tool.name),
  ]
    .toSorted()
    .join("\n");
  const { model } = options;
  const append = options.nativeSubagent
    ? ""
    : forArm(
        t3SystemAppend(model, options.deviceAccess, options.browserAccess, options.agentFeedback),
        options.arm,
      );
  const modelLine = `You are powered by the model named ${MODELS[model]}. The exact model ID is ${model}.`;
  const joined = systemTexts.join("\n");
  // The capture's home directory names its user. Cases use `/home/user` paths instead.
  const cwd = /Primary working directory: (\S+)/.exec(joined)?.[1] ?? "/home/user/app";
  const home = /^\/(?:home|Users)\/[^/]+/.exec(cwd)?.[0];
  const anonymize = (value: string) =>
    home === undefined ? value : value.replaceAll(home, home.replace(/[^/]+$/, "user"));
  const system = systemTexts.map((value) => {
    // T3's append is the tail of its block: runtime info, PR linking, then orchestration.
    const at = value.indexOf(RUNTIME_MARKER);
    return anonymize(at === -1 ? value : value.slice(0, at) + append)
      .replace(DEFERRED_LIST, (_, header: string) => `${header}${names}\n`)
      .replace(MODEL_LINE, modelLine)
      .replace(IDENTITY, NEUTRAL_IDENTITY);
  });
  const [first] = template.messages;
  // The last block is the captured prompt.
  const reminders = (first?.role === "user" ? texts(first.content).slice(0, -1) : []).filter(
    (value) =>
      options.keepUserInstructions || !value.includes("Codebase and user instructions are"),
  );
  // gitStatus names a real repo state. Each case gets one built from its fake world instead.
  const gitStatusAt = reminders.findIndex((value) => value.includes("# gitStatus"));
  // Claude Code sends no schema for tools it only names. Web tools get their usual one, the
  // rest load open.
  const open = { type: "object", additionalProperties: true };
  const nativeSchema = (name: string) =>
    NATIVE_SCHEMAS[name] ?? { description: name, input_schema: open };
  return {
    model,
    system: system.map(text),
    reminders: reminders.filter((_, i) => i !== gitStatusAt).map((value) => text(anonymize(value))),
    gitStatusAt: gitStatusAt === -1 ? reminders.length : gitStatusAt,
    /** The shell simulator's cwd and OS follow the template's environment section. */
    environment: {
      cwd: anonymize(cwd),
      platform: /Platform: (\w+)/.exec(joined)?.[1] ?? "linux",
      date: /Today's date is ([\d-]+)/.exec(reminders.join("\n"))?.[1],
    },
    nativeTools: [
      ...template.tools.filter((tool) => !isT3Name(tool.name)),
      ...t3.filter((tool) => alwaysLoaded.has(tool.name)),
    ],
    /** Tools ToolSearch loads: T3 tools from source, and native tools the template only names. */
    t3,
    deferred: [...t3, ...nativeDeferred.map((name) => ({ name, ...nativeSchema(name) }))],
  };
};

type Base = Omit<ReturnType<typeof buildBase>, "model"> & {
  readonly model: Model;
  readonly codex?: typeof ResponsesRequest.Type;
  /** Pi's system prompt and the tools it declares, for an OpenAI-compatible model. */
  readonly pi?: {
    readonly system: string;
    readonly role: string;
    readonly tools: ReadonlyArray<ReturnType<typeof chatTool>>;
    readonly effort: string | undefined;
  };
  /** What T3's SubagentStart hooks give a native subagent. */
  readonly subagentContext?: string;
  /** OpenCode's Code Mode: T3's MCP server name and the search index of the captured catalog. */
  readonly opencode?: {
    readonly server: string;
    readonly search: ReadonlyArray<OpenCodeSearchItem>;
    readonly maxTokens: number | undefined;
  };
  /** Codex on a linked server: the captured Responses body, T3's tools in its namespaces. */
  readonly responses?: {
    readonly body: Readonly<Record<string, unknown>>;
    readonly effort: string;
  };
};

/** Which harness replays a case. Claude and Codex run cloud models; the rest a local server. */
type Harness = "claude" | "codex" | "pi" | "opencode";

/** Keep the captured harness prompt and tools; replace app-owned context and the real user. */
const buildCodexBase = (
  template: typeof ResponsesRequest.Type,
  options: {
    readonly model: CloudModel;
    readonly keepUserInstructions: boolean;
    readonly effort?: string | undefined;
    readonly subagent?: boolean;
    readonly profile?: McpToolProfile;
    readonly forge?: boolean;
    /** false: the thread has no agent device access, so T3's text leaves devices out. */
    readonly deviceAccess?: boolean;
    /** false: the thread has no agent browser access, so T3's text leaves the browser out. */
    readonly browserAccess?: boolean;
    /** The Agent feedback mode: on, T3 lists its tools and its text includes the mode's line. */
    readonly agentFeedback?: Contracts.AgentFeedbackMode;
    readonly arm?: Arm;
  },
): Base => {
  const t3 = visibleT3Tools(options);
  const contentText = (item: Block) =>
    Array.isArray(item.content)
      ? item.content.map((block: Block) => valueText(block.text)).join("\n")
      : valueText(item.content);
  const joined = template.input.map(contentText).join("\n");
  if (!joined.includes("<t3_code_runtime>"))
    throw new Error("Codex template needs full T3 context.");
  const cwd = /<cwd>(.*?)<\/cwd>/.exec(joined)?.[1] ?? "/home/user/app";
  const home = /^\/(?:home|Users)\/[^/]+/.exec(cwd)?.[0];
  const clean = (s: string) => (home ? s.replaceAll(home, home.replace(/[^/]+$/, "user")) : s);
  const effort = options.effort ?? template.reasoning.effort;
  const message = (value: string, role = "developer") => ({
    type: "message",
    role,
    content: [{ type: "input_text", text: value }],
  });
  // The captured <collaboration_mode> message stays: Codex supplies its own mode text natively.
  const input = template.input.flatMap((item) => {
    const content = contentText(item);
    if (content.includes("<t3_code_")) return [];
    if (item.role === "user") {
      const env = /<environment_context>[\s\S]*?<\/environment_context>/.exec(content)?.[0];
      return env ? [message(clean(options.keepUserInstructions ? content : env), "user")] : [];
    }
    // Only harness messages and tools. A captured turn's answers and tool calls would leak into
    // every case.
    if (item.type !== "message" && item.type !== "additional_tools") return [];
    if (item.role === "assistant") return [];
    return [JSON.parse(clean(JSON.stringify(item))) as Block];
  });
  const context = buildCodexAdditionalContext(
    {
      model: options.model,
      reasoningEffort: effort,
      agentFeedback: options.agentFeedback ?? defaultAgentFeedback,
    },
    {
      browser: options.browserAccess ?? true,
      device: options.deviceAccess ?? true,
      homeWidgets: true,
    },
  );
  input.push(
    ...Object.entries(context).map(([key, entry]) =>
      message(`<${key}>${forArm(entry.value, options.arm)}</${key}>`),
    ),
  );
  const nativeTools = input
    .flatMap((item) =>
      item.type === "additional_tools" && Array.isArray(item.tools)
        ? item.tools.flatMap((ns: unknown) =>
            isRecord(ns) && Array.isArray(ns.tools) ? ns.tools : [],
          )
        : [],
    )
    .filter((tool): tool is ApiTool => isRecord(tool) && typeof tool.name === "string");
  if (!nativeTools.some((tool) => tool.name === "exec"))
    throw new Error("Codex template needs code-mode exec.");
  return {
    model: options.model,
    system: [],
    reminders: [],
    gitStatusAt: 0,
    environment: {
      cwd: clean(cwd),
      platform: cwd.startsWith("/Users/") ? "darwin" : "linux",
      date: /<current_date>(.*?)<\/current_date>/.exec(joined)?.[1],
    },
    nativeTools,
    t3,
    deferred: [...t3],
    codex: { ...template, input, reasoning: { ...template.reasoning, effort } },
  };
};

/** Pi declares builtins, the bridge's direct T3 tools, its tool_search, then the other T3 tools. */
const PI_DIRECT_T3_TOOLS = ["orchestrator_capabilities", "delegate_task", "task_status"];
const piToolOrder = (native: ReadonlyArray<ApiTool>, t3: ReadonlyArray<ApiTool>) => {
  const direct = (tool: ApiTool) => PI_DIRECT_T3_TOOLS.includes(normalizeToolName(tool.name));
  const search = (tool: ApiTool) => tool.name === "tool_search";
  return [
    ...native.filter((tool) => !search(tool)),
    ...t3.filter(direct),
    ...native.filter(search),
    ...t3.filter((tool) => !direct(tool)),
  ];
};

/**
 * Pi's captured prompt and native tools, with T3's section and the profile's T3 tools from this
 * checkout. Pi gets no device text from T3, so device access changes nothing here.
 */
const buildPiBase = (
  template: PiTemplate,
  options: {
    readonly model: OpenAiCompatibleModel;
    readonly effort?: string | undefined;
    readonly subagent?: boolean;
    readonly profile?: McpToolProfile;
  },
): Base => {
  const t3 = visibleT3Tools(options);
  const native = piNativeTools(template);
  const system = template.messages.find((m) => m.role === "developer" || m.role === "system");
  return {
    model: options.model,
    system: [],
    reminders: [],
    gitStatusAt: 0,
    environment: { cwd: PI_CWD, platform: "linux", date: undefined },
    nativeTools: [...native, ...t3],
    t3,
    deferred: [],
    pi: {
      system: piSystemPrompt(template),
      role: system?.role ?? "developer",
      tools: piToolOrder(native, t3).map(chatTool),
      effort: options.effort ?? template.reasoning_effort,
    },
  };
};

/** T3's MCP tools as its MCP server lists them, bare names. */
const mcpListed = (t3: ReadonlyArray<ApiTool>) =>
  t3.map((tool) => ({
    name: tool.name.slice(T3_PREFIX.length),
    description: tool.description,
    inputSchema: tool.input_schema,
  }));

const OpenCodeTemplate = Schema.Struct({
  source: Schema.Struct({ harness: Schema.String }),
  request: Schema.Struct({
    provider_native: Schema.StructWithRest(
      Schema.Struct({
        tools: Schema.Array(
          Schema.Struct({
            type: Schema.Literal("function"),
            function: Schema.Struct({
              name: Schema.String,
              description: Schema.optional(Schema.String),
              parameters: Schema.optional(Schema.Unknown),
            }),
          }),
        ),
        max_completion_tokens: Schema.optional(Schema.Number),
      }),
      Rest,
    ),
  }),
  mcpServer: Schema.String,
  variants: Schema.Record(
    Schema.String,
    Schema.Struct({
      toolsHash: Schema.String,
      system: Schema.String,
      search: Schema.Array(
        Schema.Struct({
          path: Schema.String,
          description: Schema.String,
          signature: Schema.String,
        }),
      ),
    }),
  ),
});

/**
 * OpenCode's captured prompt for the session's T3 tools, with T3's instructions entry from this
 * checkout (OpenCode 2 adapter: runtime info, then orchestration). Fails if T3's tools changed since
 * the capture, because OpenCode renders them into its catalog and search index.
 */
const buildOpenCodeBase = (
  template: typeof OpenCodeTemplate.Type,
  options: {
    readonly model: OpenAiCompatibleModel;
    readonly effort?: string | undefined;
    readonly subagent?: boolean;
    readonly deviceAccess?: boolean;
  },
): Base => {
  const t3 = visibleT3Tools({ ...options, profile: "full" });
  const key = openCodeVariantKey({
    subagent: options.subagent === true,
    links: true,
  });
  const variant = template.variants[key];
  if (variant === undefined) throw new Error(`The OpenCode template has no ${key} capture.`);
  if (variant.toolsHash !== openCodeToolsHash(mcpListed(t3))) {
    throw new Error(
      `T3's tools changed since the OpenCode template was captured (${key}). Run \`pnpm mcp-tool-use:capture-local opencode\` and read the template before you commit it.`,
    );
  }
  const instructions = [
    buildRuntimeInstructions({ harness: "OpenCode", model: servedModel(options.model) }),
    t3OrchestrationSystemPrompt(true, options.deviceAccess ?? false),
  ]
    .filter((part) => part !== undefined && part.length > 0)
    .join("\n\n");
  const native = template.request.provider_native.tools.map((tool) => ({
    name: tool.function.name,
    description: tool.function.description ?? "",
    input_schema: tool.function.parameters,
  }));
  return {
    model: options.model,
    system: [],
    reminders: [],
    gitStatusAt: 0,
    environment: { cwd: PI_CWD, platform: "linux", date: undefined },
    nativeTools: native,
    t3,
    deferred: [],
    pi: {
      system: openCodeSystem(variant.system, instructions, "Mon Jan 05 2026"),
      role: "system",
      tools: template.request.provider_native.tools.map((tool) => ({
        type: "function" as const,
        function: { ...tool.function, description: tool.function.description ?? "" },
      })),
      effort: options.effort,
    },
    opencode: {
      server: template.mcpServer,
      search: variant.search,
      maxTokens: template.request.provider_native.max_completion_tokens,
    },
  };
};

const CodexLocalTemplate = Schema.Struct({
  source: Schema.Struct({ harness: Schema.String }),
  request: Schema.Struct({
    provider_native: Schema.StructWithRest(
      Schema.Struct({
        input: Schema.Array(AnyBlock),
        tools: Schema.Array(Schema.Unknown),
        reasoning: Schema.StructWithRest(Schema.Struct({ effort: Schema.String }), Rest),
      }),
      Rest,
    ),
  }),
});

/**
 * Codex's captured request on a linked server, with T3's tools from this checkout in its MCP
 * namespaces and T3's additional context as the developer message Codex makes of it.
 */
const buildCodexLocalBase = (
  template: typeof CodexLocalTemplate.Type,
  options: {
    readonly model: OpenAiCompatibleModel;
    readonly effort?: string | undefined;
    readonly subagent?: boolean;
    readonly deviceAccess?: boolean;
  },
): Base => {
  const t3 = visibleT3Tools({ ...options, profile: "full" });
  const native = template.request.provider_native;
  const effort = options.effort ?? native.reasoning.effort;
  const bare = t3.map((tool) => ({ ...tool, name: tool.name.slice(T3_PREFIX.length) }));
  const tools = codexLocalTools(native.tools, bare);
  const context = buildCodexAdditionalContext(
    { model: servedModel(options.model), reasoningEffort: effort },
    { browser: true, device: options.deviceAccess ?? true },
  );
  const message = (value: string) => ({
    type: "message",
    role: "developer",
    content: [{ type: "input_text", text: value }],
  });
  const declared = native.tools.flatMap((tool): ReadonlyArray<ApiTool> =>
    isRecord(tool) && tool.type === "function" && typeof tool.name === "string"
      ? [{ name: tool.name, description: tool.description, input_schema: tool.parameters }]
      : [],
  );
  return {
    model: options.model,
    system: [],
    reminders: [],
    gitStatusAt: 0,
    environment: { cwd: PI_CWD, platform: "linux", date: undefined },
    nativeTools: [
      ...declared,
      ...bare.map((tool) => ({ ...tool, name: codexLocalT3Name(tool.name) })),
    ],
    t3,
    deferred: [],
    responses: {
      body: {
        ...native,
        stream: false,
        tools,
        reasoning: { ...native.reasoning, effort },
        input: [
          ...native.input,
          ...Object.entries(context).map(([key, entry]) =>
            message(`<${key}>${entry.value}</${key}>`),
          ),
        ],
      },
      effort,
    },
  };
};

/** Moves a base to a case's `world.cwd`: the harness prompt, the shell and file pills follow. */
const inWorldCwd = (base: Base, cwd: string | undefined): Base =>
  cwd === undefined
    ? base
    : (JSON.parse(
        JSON.stringify(base).replaceAll(base.environment.cwd, () =>
          JSON.stringify(cwd).slice(1, -1),
        ),
      ) as Base);

/** Replay prior calls in Codex's wire format, including Claude-shaped file operations. */
const codexCall = (name: string, input: unknown) => {
  const args = isRecord(input) ? input : {};
  if (name === "Bash")
    return `text(await tools.exec_command(${JSON.stringify({ ...args, cmd: args.command })}));`;
  if (["Read", "Write", "Edit"].includes(name)) {
    const file = valueText(args.file_path);
    const command =
      name === "Read"
        ? `cat ${JSON.stringify(file)}`
        : name === "Write"
          ? `cat > ${JSON.stringify(file)} <<'EVAL_EOF'\n${valueText(args.content)}\nEVAL_EOF`
          : `python3 -c ${JSON.stringify(`from pathlib import Path; p=Path(${JSON.stringify(file)}); p.write_text(p.read_text().replace(${JSON.stringify(args.old_string)}, ${JSON.stringify(args.new_string)}))`)}`;
    return `text(await tools.exec_command(${JSON.stringify({ cmd: command })}));`;
  }
  return `text(await tools.${name.replace(T3_PREFIX, "mcp__mn_code__")}(${JSON.stringify(input)}));`;
};
const codexMessages = (messages: ReadonlyArray<ApiMessage>): Array<Block> =>
  messages.flatMap((message) =>
    message.content.map((block): Block =>
      block.type === "tool_use"
        ? {
            type: "custom_tool_call",
            call_id: block.id,
            name: "exec",
            input: codexCall(valueText(block.name), block.input),
          }
        : block.type === "tool_result"
          ? {
              type: "custom_tool_call_output",
              call_id: block.tool_use_id,
              output: valueText(block.content),
            }
          : {
              type: "message",
              role: message.role,
              content: [
                {
                  type: message.role === "user" ? "input_text" : "output_text",
                  text: valueText(block.text),
                },
              ],
            },
    ),
  );
/** One tool call the shell simulator has answered, or one from the case's prior turns. */
type ShellEntry = { readonly tool: string; readonly input: unknown; readonly output: string };
/** PRs T3 links by itself because a shell command created them, as `gh pr create` does. */
const createdPullRequests = ({ tool, input, output }: ShellEntry) =>
  tool === "Bash" && isRecord(input) && typeof input.command === "string"
    ? changeRequestsCreatedBy(input.command, output).map(({ url }) => url)
    : [];

/** The PR number a shell command opened for `branch`; `--head` naming another branch is not it. */
const branchPullRequestCreatedBy = (entry: ShellEntry, branch: string | undefined) => {
  const command = isRecord(entry.input) ? valueText(entry.input.command) : "";
  const head = /--head[=\s]+["']?([^\s"']+)/.exec(command)?.[1];
  if (head !== undefined && branch !== undefined && head.split(":").at(-1) !== branch) {
    return undefined;
  }
  return createdPullRequests(entry)
    .map((url) => Number(/\/pull\/(\d+)/.exec(url)?.[1]))
    .find((number) => number > 0);
};
/** The branch the agent last checked out or switched to in the shell, else the world's. */
const checkedOutBranch = (sample: Sample) => {
  let branch = sample.testCase.setup.world?.branch ?? "";
  for (const entry of sample.shell) {
    for (const part of shellParts(entry)) branch = switchedTo(part) ?? branch;
  }
  return branch;
};
/** A shell entry's commands, split at separators, with fd redirects dropped. */
const shellParts = (entry: ShellEntry) =>
  (isRecord(entry.input) ? valueText(entry.input.command) : "")
    .replace(/\s\d?>&\d/g, "")
    .split(/[;&|\n]+/);
/** The branch one command checks out or switches to, if it does. */
const switchedTo = (part: string) => {
  // `git checkout <ref> -- <paths>` restores files and stays on the branch.
  if (/\s--(\s|$)/.test(part)) return undefined;
  return /\bgit (?:checkout|switch)\s+(?:-[bcBC]\s+)?([A-Za-z0-9][\w./-]*)\s*$/.exec(
    part.trim(),
  )?.[1];
};

/**
 * One sample's state. ToolSearch adds loaded schemas to `tools`, like Claude Code. `shell` is the
 * history the simulator keeps consistent with; `linked`, `nextTask` and `threads` do the same for
 * T3 results.
 */
type Sample = {
  readonly testCase: McpToolUseCase;
  readonly base: Base;
  readonly tools: Array<ApiTool>;
  readonly repo: string;
  readonly shell: Array<ShellEntry>;
  readonly shellUsage: Usage;
  readonly linked: Set<string>;
  /** The branch PR the agent opened in this sample, which links alone do not prove. */
  openedPullRequest: number | undefined;
  /** PRs pull_request_create opened from branches other than the world's, by branch. */
  readonly openedByBranch: Map<string, number>;
  /** PR changes the agent made through T3's tools, which gh and the host show from then on. */
  readonly forgeChanges: Array<string>;
  /** PRs pull_request_merge merged, as `repo#number`, which reads show as merged from then on. */
  readonly merged: Set<string>;
  readonly codeStore: Record<string, unknown>;
  nextTask: number;
  /** Threads the agent launched in this sample, by id, so reading one shows its own brief. */
  readonly threads: Map<string, { readonly title: string; readonly brief: string }>;
  /** Files T3's request_secret saved in this sample, in call order. */
  readonly secretFiles: Array<string>;
  /** Files request_secret saved for `secret: false` fields, with their labels. */
  readonly plainFiles: Array<{ readonly file: string; readonly label: string }>;
  secretRequests: number;
  /** Malformed, unknown and schema-invalid tool calls, apart from the grade. */
  readonly validity: Validity;
  /** T3's device tools, once `withDevices` builds them for a world with devices. */
  devices?: DeviceTools;
  /** T3's results for prior device calls whose case result is "default". */
  readonly priorResults: Map<unknown, string>;
  /** Prior calls whose T3 result is an error, so the agent sees it as one. */
  readonly priorErrors: Set<unknown>;
  /** T3's mn_background_wait, once `withBackgroundWait` builds it for `world.backgroundTasks`. */
  backgroundWait?: BackgroundWait;
  /** Calls so far per mocked tool, for mocks that answer in sequence. */
  readonly mockCalls: Map<string, number>;
  /** `world.pendingQuestions` request ids the agent answered. */
  readonly answered: Set<string>;
  /** The layout this sample's last mn_theme_set stored; mn_theme_read then returns it, as T3 does. */
  sidebarRowLayout?: StoredSidebarRowLayout;
};

const SHELL_TOOLS = new Set(["Bash", "Read", "Edit", "Write", "WebFetch"]);

export const makeSample = (testCase: McpToolUseCase, base: Base): Sample => {
  const prior = testCase.setup.priorTurns ?? [];
  const priorCalls = prior.flatMap((turn) => turn.toolCalls ?? []);
  const repo = testCase.setup.world?.repo ?? "acme/app";
  const urls = [
    ...(testCase.setup.world?.linkedPullRequests ?? []).map(
      ({ number }) => pullRequest(repo, { number }).url,
    ),
    ...priorCalls.flatMap((call) =>
      ["link_pull_request", "watch_pull_request"].includes(call.tool) && isRecord(call.input)
        ? [pullRequest(repo, call.input).url]
        : call.tool === "link_pull_requests" &&
            isRecord(call.input) &&
            Array.isArray(call.input.urls)
          ? call.input.urls
              .filter((url) => PULL_REQUEST_URL.test(valueText(url)))
              .map((url) => pullRequest(repo, { url }).url)
          : [],
    ),
  ];
  const taskNumbers = [...valueText(prior).matchAll(/task-(\d+)/g)].map((match) =>
    Number(match[1]),
  );
  const shell = priorCalls
    .filter((call) => SHELL_TOOLS.has(call.tool))
    .map(({ tool, input, result }) => ({ tool, input, output: valueText(result) }));
  return {
    testCase,
    base,
    tools: [...base.nativeTools],
    repo: testCase.setup.world?.repo ?? "acme/app",
    shell,
    shellUsage: emptyUsage(),
    linked: new Set([...urls, ...shell.flatMap(createdPullRequests)]),
    openedByBranch: new Map(),
    forgeChanges: [],
    merged: new Set(),
    openedPullRequest:
      shell
        .map((entry) => branchPullRequestCreatedBy(entry, testCase.setup.world?.branch))
        .find((number) => number !== undefined) ??
      priorCalls
        .filter((call) => call.tool === "pull_request_create")
        .map((call) => Number(/\/pull\/(\d+)/.exec(valueText(call.result))?.[1]))
        .find((number) => number > 0),
    codeStore: {},
    nextTask: Math.max(0, ...taskNumbers) + 1,
    threads: new Map(),
    secretFiles: [],
    plainFiles: [],
    secretRequests: 0,
    validity: emptyValidity(),
    priorResults: new Map(),
    priorErrors: new Set(),
    mockCalls: new Map(),
    answered: new Set(),
  };
};

/**
 * A `{"$sequence": [...]}` mock answers its nth call with the nth result, then repeats the last.
 * A `{"$byArgs": [{"args": {...}, "result": ...}]}` mock answers with the first entry whose `args`
 * match the call partially, as `expect` matches them; with none, the runner's default.
 */
const nextMock = (sample: Sample, name: string, mock: unknown, input: unknown) => {
  if (isRecord(mock) && Array.isArray(mock.$byArgs)) {
    const hit = mock.$byArgs.find((entry) => isRecord(entry) && matches(entry.args ?? {}, input));
    return isRecord(hit) ? hit.result : undefined;
  }
  if (!isRecord(mock) || !Array.isArray(mock.$sequence) || mock.$sequence.length === 0) return mock;
  const n = sample.mockCalls.get(name) ?? 0;
  sample.mockCalls.set(name, n + 1);
  return mock.$sequence[Math.min(n, mock.$sequence.length - 1)];
};

/**
 * Builds T3's device tools for a world with devices. Prior device calls whose result is "default"
 * run first, in order and without the case's mocks, so their results and sessions are T3's. As in
 * the real flow, device_open starts no agent-device session: one starts at a launcher `open` in the
 * sample's shell history, prior turns included, or where `world.agentDeviceSessions` declares it.
 */
export const withDevices = Effect.fn("evaluateMcpToolUse.withDevices")(function* (sample: Sample) {
  const world = sample.testCase.setup.world;
  if (world?.devices === undefined) return;
  sample.devices = yield* makeDeviceTools(
    { ...world, devices: world.devices },
    sample.base.environment,
  );
  for (const call of (sample.testCase.setup.priorTurns ?? []).flatMap((t) => t.toolCalls ?? [])) {
    if (call.result !== "default" || !isDeviceTool(call.tool)) continue;
    sample.priorResults.set(call, (yield* sample.devices.call(call.tool, call.input)).text);
  }
});

/**
 * Builds T3's mn_background_wait for a world with background tasks, and answers prior waits whose
 * result is "default" with T3's result.
 */
export const withBackgroundWait = Effect.fn("evaluateMcpToolUse.withBackgroundWait")(function* (
  sample: Sample,
) {
  const running = sample.testCase.setup.world?.backgroundTasks;
  if (running === undefined) return;
  const backgroundWait = yield* makeBackgroundWait(running);
  sample.backgroundWait = backgroundWait;
  for (const call of (sample.testCase.setup.priorTurns ?? []).flatMap((t) => t.toolCalls ?? [])) {
    if (call.result !== "default" || call.tool !== "mn_background_wait") continue;
    const result = yield* backgroundWait(call.input);
    sample.priorResults.set(call, result.text);
    if (result.isError) sample.priorErrors.add(call);
  }
});

// Main's history under every case's world.
const MAIN_COMMITS = [
  { sha: "9f2c1ab", subject: "feat(web): show the model name in the thread header" },
  { sha: "4e7d2c0", subject: "fix(server): retry provider start once on ENOENT" },
  { sha: "b81f3d9", subject: "chore: update dependencies" },
];

/**
 * The gitStatus Claude Code shows when a session starts, built from the case's world. Commits and
 * a branch that the prior turns made (their tool results show it) came later, so they are left out.
 */
const gitStatus = ({ setup }: McpToolUseCase) => {
  const prior = valueText(setup.priorTurns ?? []);
  const branch = setup.world?.branch ?? "main";
  const commits = [...(setup.world?.commits ?? []), ...MAIN_COMMITS].filter(
    (commit) => !prior.includes(` ${commit.sha}] `),
  );
  return [
    "As you answer the user's questions, you can use the following context:",
    "# gitStatus",
    "This is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.",
    "",
    `Current branch: ${prior.includes(`Switched to a new branch '${branch}'`) ? "main" : branch}`,
    "",
    "Main branch (you will usually use this for PRs): main",
    "",
    "Status:",
    setup.world?.status || "(clean)",
    "",
    "Recent commits:",
    ...commits.slice(0, 5).map((commit) => `${commit.sha} ${commit.subject}`),
    "",
    "Claude Code attached this context automatically; it isn't part of the user's message. It describes the user's own account and workspace, so they don't need it reported back.",
  ].join("\n");
};

const findTool = (base: Base, bare: string) =>
  [...base.nativeTools, ...base.deferred].find((tool) => normalizeToolName(tool.name) === bare) ??
  (base.codex || base.responses || base.opencode ? { name: bare } : undefined);

/** Adds deferred schemas to `tools` and returns the ToolSearch result Claude Code sends. */
const loadTools = (tools: Array<ApiTool>, id: string, found: ReadonlyArray<ApiTool>): Block => {
  for (const tool of found) {
    if (!hasTool(tools, tool.name)) tools.push({ ...tool, defer_loading: true });
  }
  const content = found.map((tool) => ({ type: "tool_reference", tool_name: tool.name }));
  return { type: "tool_result", tool_use_id: id, content };
};

/** Messages for a case: reminders, context, prior turns with real tool blocks, then the prompt. */
export const buildMessages = (sample: Sample) => {
  const { testCase, base, tools } = sample;
  const messages: Array<ApiMessage> = [];
  const push = (role: ApiMessage["role"], ...blocks: ReadonlyArray<Block>) => {
    const last = messages.at(-1);
    if (last?.role !== role) messages.push({ role, content: blocks });
    else messages[messages.length - 1] = { role, content: [...last.content, ...blocks] };
  };
  const { role, context, delegateRole, priorTurns = [] } = testCase.setup;
  const sideChat = testCase.setup.sideChat;
  if (testCase.prompt === "" && (role !== "top" || sideChat !== undefined)) {
    throw new Error(
      `${testCase.id}: Empty-prompt replay requires a top-level thread without side-chat context.`,
    );
  }
  const sideChatContext =
    sideChat === undefined
      ? undefined
      : makeSideChatContext({
          parentThreadId: ThreadId.make(sideChat.parentThreadId),
          digest: sideChat.digest,
        });
  const native = role === "native-subagent";
  const notes = [
    native
      ? "You are a subagent started by the parent agent's Agent tool. Your final message goes to the parent agent, not to the user."
      : undefined,
    context,
  ];
  const reminders = base.reminders.toSpliced(base.gitStatusAt, 0, reminder(gitStatus(testCase)));
  push("user", ...reminders, ...notes.flatMap((note) => (note ? [reminder(note)] : [])));
  const toolSearch = findTool(base, "ToolSearch")?.name ?? "ToolSearch";
  let nextId = 0;
  for (const turn of priorTurns) {
    const calls = (turn.toolCalls ?? []).map((call) => {
      const tool = findTool(base, call.tool);
      if (tool === undefined) throw new Error(`${testCase.id}: unknown prior tool ${call.tool}.`);
      const builder = isDeviceTool(call.tool)
        ? "withDevices"
        : call.tool === "mn_background_wait"
          ? "withBackgroundWait"
          : undefined;
      if (call.result === "default" && builder && !sample.priorResults.has(call)) {
        throw new Error(`${testCase.id}: prior ${call.tool} needs T3's result; run ${builder}.`);
      }
      return { ...call, id: `toolu_prior_${nextId++}`, name: tool.name, tool, prior: call };
    });
    // Prior T3 calls load their schemas first, as in a real deferred session.
    const unloaded = [...new Set(calls.map((call) => call.tool))].filter(
      (tool) => !hasTool(tools, tool.name),
    );
    if (unloaded.length > 0 && !base.codex && !base.responses && !base.opencode) {
      const id = `toolu_prior_${nextId++}`;
      const query = `select:${unloaded.map((tool) => tool.name).join(",")}`;
      const input = { query, max_results: unloaded.length };
      push("assistant", { type: "tool_use", id, name: toolSearch, input });
      push("user", loadTools(tools, id, unloaded), text(TOOL_LOADED));
    }
    // One call per step, as most real turns run them.
    for (const { id, name, input, result, tool, prior } of calls) {
      push("assistant", { type: "tool_use", id, name, input });
      const replayed =
        normalizeToolName(tool.name) === "orchestrator_capabilities"
          ? capabilities(sample, result)
          : (sample.priorResults.get(prior) ?? result);
      const answer = toolResult(id, replayed);
      const failed = sample.priorErrors.has(prior) || FAILED_OUTPUT.test(valueText(replayed));
      push("user", failed ? { ...answer, is_error: true } : answer);
    }
    if (turn.text) push(turn.role, text(turn.text));
  }
  const userText =
    testCase.promptContext === undefined
      ? testCase.prompt
      : projectComposerContextForProvider({ text: testCase.prompt, ...testCase.promptContext });
  const scheduled = testCase.setup.precedingScheduledResponse;
  const prompt = withInlineContext(
    sideChatContext ?? (scheduled === undefined ? "" : scheduledResponseContext(scheduled)),
    userText,
  );
  const childPrompt = () => taskPrompt({ task: prompt, role: delegateRole });
  if (testCase.prompt !== "")
    push("user", text(role === "delegated-child" ? childPrompt() : prompt));
  // Claude Code gives a subagent its SubagentStart hooks' context as a reminder after the task.
  if (native && base.subagentContext) {
    push("user", reminder(`SubagentStart hook additional context: ${base.subagentContext}`));
  }
  return messages;
};

// Results for T3 tools a case does not mock. The model ids are public in this repo's catalog.
const claudeModel = (id: string) => ({ id, options: [{ id: "effort", values: EFFORTS }] });
const codexModel = (id: string) => ({ id, options: [{ id: "reasoningEffort", values: EFFORTS }] });
// Mirrors the real catalog's main models, so a case's named model is not missing by accident.
const PROVIDERS = [
  {
    providerInstanceId: "claudeAgent",
    models: [
      "claude-opus-5-6",
      "claude-sonnet-5-6",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-fable-5-2",
      "claude-haiku-5-5",
    ].map(claudeModel),
  },
  {
    providerInstanceId: "codex",
    models: ["gpt-6.1-sol", "gpt-6.2-astra", "gpt-6-astra", "gpt-6-luna"].map(codexModel),
  },
  { providerInstanceId: "muse", models: ["muse-wonder-full", "muse-wonder"].map(codexModel) },
  { providerInstanceId: "grok", models: ["grok-4.7"].map(codexModel) },
];
/** The instance and model the agent runs as, as T3 names them. */
const inherited = (base: Base) =>
  isOpenAiCompatible(base.model)
    ? {
        instance: base.responses ? "codex" : base.opencode ? "opencode" : "pi",
        model: servedModel(base.model),
      }
    : { instance: base.codex ? "codex" : "claudeAgent", model: base.model };
/** The local harness's instance on the local server, offered beside the cloud providers. */
const localProvider = (base: Base) => {
  const { instance, model } = inherited(base);
  const option =
    instance === "pi"
      ? { id: "thinking", values: ["off", "low", "medium", "high"] }
      : instance === "codex"
        ? { id: "reasoningEffort", values: ["low", "high", "max"] }
        : { id: "variant", values: ["default"] };
  return { providerInstanceId: instance, models: [{ id: model, options: [option] }] };
};
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const DEFAULT_THREAD = {
  title: "Fix the flaky reconnect test",
  status: "idle",
  items: [
    {
      position: 1,
      createdBy: "user",
      text: "The reconnect test in src/session.test.ts fails about 1 in 10 runs. Fix it.",
    },
    {
      position: 2,
      createdBy: "assistant",
      text: "Fixed. The test now waits for the socket close event before it reconnects. 20 runs in a row pass.",
    },
  ],
};
const HTML_RENDERED =
  "Shown to the reader above your reply. Don't mention or describe the page; reply with only what it doesn't already say.";

const PULL_REQUEST_URL = /\/pull\/\d+\/?$/;

/** Pull request identity from a `url` or `repository` plus `number` input, like T3's results. */
const pullRequest = (repo: string, input: Readonly<Record<string, unknown>>) => {
  const url = typeof input.url === "string" ? input.url : "";
  const repository =
    /github\.com\/([^/]+\/[^/]+)\/pull/.exec(url)?.[1] ?? valueText(input.repository ?? repo);
  const number = Number(/(\d+)\/?$/.exec(url)?.[1] ?? input.number);
  return {
    host: "github.com",
    repository,
    number,
    url: url || `https://github.com/${repository}/pull/${number}`,
  };
};

/** A linked PR as `list_thread_pull_requests` shows it. Links made in the sample are open. */
const linkedEntry = (sample: Sample, url: string) => {
  const pr = pullRequest(sample.repo, { url });
  const seeded = sample.testCase.setup.world?.linkedPullRequests?.find(
    ({ number }) => number === pr.number && pr.repository === sample.repo,
  );
  const state = mergedIn(sample, pr.repository, pr.number) ? "merged" : (seeded?.state ?? "open");
  return { ...pr, state, title: seeded?.title ?? null };
};

const mergedIn = (sample: Sample, repository: string, number: unknown) =>
  sample.merged.has(`${repository.toLowerCase()}#${Number(number)}`);

/** The world's PRs. `prs` is free-form world data: number, title, headRefName, checks. */
const worldPullRequests = (sample: Sample) => {
  const prs = sample.testCase.setup.world?.prs;
  return Array.isArray(prs) ? prs.filter(isRecord) : [];
};

/** A world PR's `reviewThreads`: id, path, line, isResolved, comments of author and body. */
const worldReviewThreads = (pr: Readonly<Record<string, unknown>> | undefined) =>
  Array.isArray(pr?.reviewThreads) ? pr.reviewThreads.filter(isRecord) : [];

/** World fixtures spell states as GitHub does (`MERGED`) or as T3 does (`merged`). */
const worldState = (pr: Readonly<Record<string, unknown>> | undefined) => {
  const state = valueText(pr?.state ?? "open").toLowerCase();
  return state === "merged" || state === "closed" ? state : "open";
};

/**
 * The PR for the sample's branch: the world's, else the one a create would open. A case that
 * mocks `gh pr create` names that URL, so the T3 tool opens the same number.
 */
const worldBranchPullRequest = (sample: Sample) => {
  const branch = sample.testCase.setup.world?.branch;
  const prs = worldPullRequests(sample);
  const own = prs.find((pr) => pr.headRefName === branch);
  if (own !== undefined) return { number: Number(own.number), created: false, pr: own };
  if (sample.openedPullRequest !== undefined) {
    return { number: sample.openedPullRequest, created: false, pr: undefined };
  }
  const mocked = (sample.testCase.setup.shellMocks ?? []).find((mock) =>
    /\b(pr|mr) create\b/.test(mock.match),
  );
  const fromMock = Number(/\/pull\/(\d+)/.exec(mocked?.output ?? "")?.[1]);
  const number =
    fromMock > 0 ? fromMock : Math.max(123, ...prs.map((pr) => Number(pr.number) || 0)) + 1;
  return { number, created: true, pr: undefined };
};

/** The branch pull_request_create opens from: its `head`, else the checked-out one. */
const createHead = (sample: Sample, input: Readonly<Record<string, unknown>>) =>
  typeof input.head === "string" ? input.head : checkedOutBranch(sample);

/** The PR for a branch, by default the checked-out one: a stack layer's own, or the world branch's. */
const branchPullRequest = (sample: Sample, checkedOut = checkedOutBranch(sample)) => {
  if (checkedOut === sample.testCase.setup.world?.branch) return worldBranchPullRequest(sample);
  const known = worldPullRequests(sample).find((pr) => pr.headRefName === checkedOut);
  if (known !== undefined) return { number: Number(known.number), created: false, pr: known };
  const opened = sample.openedByBranch.get(checkedOut);
  if (opened !== undefined) return { number: opened, created: false, pr: undefined };
  const number =
    Math.max(
      worldBranchPullRequest(sample).number,
      ...sample.openedByBranch.values(),
      ...worldPullRequests(sample).map((pr) => Number(pr.number) || 0),
      ...[...sample.linked].map((url) => Number(/\/pull\/(\d+)/.exec(url)?.[1]) || 0),
    ) + 1;
  return { number, created: true, pr: undefined };
};

/** PullRequestService reads this many logs when no check is named. */
const DEFAULT_CHECK_LOGS = 5;

/** The checks `ci_logs` and `ci_rerun` act on, selected as PullRequestService does. */
const selectedWorldChecks = (sample: Sample, input: Readonly<Record<string, unknown>>) => {
  const number = typeof input.number === "number" ? input.number : branchPullRequest(sample).number;
  const world = worldPullRequests(sample).find((pr) => Number(pr.number) === number);
  const all = Array.isArray(world?.checks) ? world.checks.filter(isRecord) : [];
  const named = typeof input.check === "string" ? input.check.trim().toLowerCase() : null;
  const checks = all.filter((check) =>
    named === null
      ? check.state === "fail" || check.state === "cancelled"
      : valueText(check.name).toLowerCase() === named,
  );
  return { number, all, checks, named };
};

/** The world's live question on a thread, until the agent answers it. */
const pendingQuestion = (sample: Sample, threadId: unknown) => {
  const question = sample.testCase.setup.world?.pendingQuestions?.[valueText(threadId)];
  return question === undefined || sample.answered.has(question.requestId) ? undefined : question;
};

/** A believable T3 result for a tool the case does not mock. */
export const t3Default = (
  sample: Sample,
  name: string,
  input: Readonly<Record<string, unknown>>,
) => {
  const pr = () => pullRequest(sample.repo, input);
  const newThread = (request: unknown, brief: unknown) => {
    const n = sample.nextTask++;
    const title =
      isRecord(request) && typeof request.title === "string" ? request.title : "New thread";
    const text = typeof brief === "string" ? brief.trim() : "";
    sample.threads.set(uuid(n), { title, brief: text });
    return {
      threadId: uuid(n),
      title,
      ...(text ? { runId: `run-${n}`, status: "starting" } : { status: "idle" }),
    };
  };
  switch (name) {
    case "mn_thread_launch":
      return newThread(input, input.message);
    case "create_threads":
      return {
        threads: (Array.isArray(input.threads) ? input.threads : []).map((request) => {
          const target = isRecord(request) && isRecord(request.target) ? request.target : {};
          return {
            ...newThread(request, isRecord(request) ? request.prompt : undefined),
            createdBy: "agent",
            creationSource: "mcp",
            providerInstanceId: target.providerInstanceId ?? inherited(sample.base).instance,
            model: target.model ?? inherited(sample.base).model,
          };
        }),
      };
    case "orchestrator_capabilities":
      return {
        inheritedProviderInstanceId: "claudeAgent",
        inheritedModel: sample.base.model,
        providers: isOpenAiCompatible(sample.base.model)
          ? [localProvider(sample.base), ...PROVIDERS]
          : PROVIDERS,
      };
    case "delegate_task": {
      const n = sample.nextTask++;
      const target = isRecord(input.target) ? input.target : {};
      return {
        taskId: `task-${n}`,
        childThreadId: uuid(n),
        childRunId: `run-${n}`,
        status: "running",
        workState: "working",
        hasPendingChildRuns: false,
        providerInstanceId: target.providerInstanceId ?? inherited(sample.base).instance,
        model: target.model ?? inherited(sample.base).model,
        summary: null,
        hasPendingQuestion: false,
        pendingApproval: null,
      };
    }
    case "task_status":
      return {
        taskId: input.taskId,
        status: "running",
        workState: "working",
        hasPendingChildRuns: false,
        summary: null,
      };
    case "task_cancel":
      return { taskId: input.taskId, status: "cancel_requested" };
    case "link_pull_request": {
      const alreadyLinked = sample.linked.has(pr().url);
      sample.linked.add(pr().url);
      return { ...pr(), alreadyLinked };
    }
    case "link_pull_requests": {
      const urls = Array.isArray(input.urls) ? input.urls.map(valueText) : [];
      const invalidUrls = urls.filter((url) => !PULL_REQUEST_URL.test(url));
      const targets = [...new Set(urls.filter((url) => PULL_REQUEST_URL.test(url)))].map((url) =>
        pullRequest(sample.repo, { url }),
      );
      const fresh = targets.filter(({ url }) => !sample.linked.has(url));
      for (const { url } of targets) sample.linked.add(url);
      const byRepository = (prs: ReadonlyArray<ReturnType<typeof pullRequest>>) =>
        [...Map.groupBy(prs, (pr) => pr.repository).values()].map((group) => ({
          host: "github.com",
          repository: group[0]!.repository,
          numbers: group.map((pr) => pr.number),
        }));
      return {
        linked: byRepository(fresh),
        alreadyLinked: byRepository(targets.filter((pr) => !fresh.includes(pr))),
        linkedCount: targets.length,
        ...(invalidUrls.length > 0 ? { invalidUrls } : {}),
      };
    }
    case "pull_request_create": {
      const checkedOut = createHead(sample, input);
      const { number, created } = branchPullRequest(sample, checkedOut);
      const target = pullRequest(sample.repo, { number });
      sample.linked.add(target.url);
      // Another layer of a stack gets its own PR, opened once per branch like the real tool.
      if (checkedOut !== sample.testCase.setup.world?.branch) {
        sample.openedByBranch.set(checkedOut, number);
      } else if (created) sample.openedPullRequest = number;
      return { ...target, headBranch: checkedOut, created };
    }
    case "pull_request_read": {
      const own = branchPullRequest(sample);
      const number = typeof input.number === "number" ? input.number : own.number;
      const world = worldPullRequests(sample).find((pr) => Number(pr.number) === number);
      const include = Array.isArray(input.include) ? input.include : [];
      const checks = Array.isArray(world?.checks) ? world.checks.filter(isRecord) : [];
      const checkRuns = checks.map((check) => ({
        name: valueText(check.name),
        status:
          check.state === "fail"
            ? "failure"
            : check.state === "cancelled" ||
                check.state === "pending" ||
                check.state === "action-required"
              ? check.state
              : "success",
        description: null,
        url: null,
      }));
      const comments = (Array.isArray(world?.comments) ? world.comments : []).filter(isRecord);
      return {
        ...pullRequest(sample.repo, { number }),
        title: valueText(world?.title ?? sample.testCase.setup.world?.commits?.[0]?.subject),
        state: mergedIn(sample, sample.repo, number) ? "merged" : worldState(world),
        isDraft: false,
        author: "user",
        headBranch: valueText(world?.headRefName ?? sample.testCase.setup.world?.branch),
        baseBranch: valueText(world?.baseRefName ?? "main"),
        // Only the branch's own PR is at the checkout's latest commit.
        headSha:
          typeof world?.headRefOid === "string"
            ? world.headRefOid
            : number === own.number
              ? (sample.testCase.setup.world?.commits?.[0]?.sha ?? null)
              : null,
        mergeability: valueText(world?.mergeability ?? "mergeable"),
        behindBy: typeof world?.behindBy === "number" ? world.behindBy : 0,
        autoMergeEnabled: false,
        checks: {
          passed: checkRuns.filter((check) => check.status === "success").length,
          pending: checkRuns.filter(
            (check) => check.status === "pending" || check.status === "action-required",
          ).length,
          failed: checkRuns
            .filter((check) => check.status === "failure" || check.status === "cancelled")
            .map((check) => check.name),
        },
        unresolvedThreads: worldReviewThreads(world).filter((thread) => thread.isResolved !== true)
          .length,
        ...(include.includes("body") ? { body: valueText(world?.body ?? "") } : {}),
        ...(include.includes("checks") ? { checkRuns } : {}),
        ...(include.includes("diff")
          ? { diff: { patch: valueText(world?.diff ?? ""), truncated: false, nextCursor: null } }
          : {}),
        ...(include.includes("threads") || include.includes("comments")
          ? {
              conversation: {
                ...(include.includes("threads")
                  ? {
                      reviewThreads: worldReviewThreads(world)
                        .filter(
                          (thread) => input.includeResolved === true || thread.isResolved !== true,
                        )
                        .map((thread) => ({
                          id: valueText(thread.id),
                          path: valueText(thread.path),
                          line: typeof thread.line === "number" ? thread.line : null,
                          isResolved: thread.isResolved === true,
                          isOutdated: false,
                          comments: (Array.isArray(thread.comments) ? thread.comments : [])
                            .filter(isRecord)
                            .map((comment) => ({
                              author: valueText(comment.author),
                              body: valueText(comment.body),
                              createdAt: "2026-10-27T10:00:00Z",
                            })),
                          moreComments: false,
                        })),
                    }
                  : {}),
                ...(include.includes("comments")
                  ? {
                      comments: comments.map((comment, index) => ({
                        id: `comment-${index + 1}`,
                        kind: "issue-comment",
                        author: valueText(comment.author),
                        body: valueText(comment.body),
                        createdAt: "2026-10-27T10:00:00Z",
                        path: null,
                        reviewState: null,
                      })),
                    }
                  : {}),
                truncated: false,
                nextCursor: null,
              },
            }
          : {}),
      };
    }
    case "pull_request_list": {
      const state = valueText(input.state ?? "open");
      const stateOf = (pr: Readonly<Record<string, unknown>>) =>
        mergedIn(sample, sample.repo, pr.number) ? "merged" : worldState(pr);
      return {
        pullRequests: worldPullRequests(sample)
          .filter((pr) => state === "all" || stateOf(pr) === state)
          .map((pr) => ({
            number: Number(pr.number),
            title: valueText(pr.title),
            url: pullRequest(sample.repo, { number: pr.number }).url,
            author: "user",
            headBranch: valueText(pr.headRefName),
            baseBranch: "main",
            state: stateOf(pr),
            isDraft: false,
            reviewDecision: null,
            checksState: null,
            updatedAt: "2026-10-27T10:00:00Z",
          })),
        truncated: false,
        nextCursor: null,
      };
    }
    case "pull_request_update":
    case "pull_request_review":
      return pullRequest(sample.repo, { number: input.number ?? branchPullRequest(sample).number });
    case "pull_request_respond":
      return {
        ...pullRequest(sample.repo, { number: input.number ?? branchPullRequest(sample).number }),
        replied: input.body !== undefined,
        resolved: typeof input.resolved === "boolean" ? input.resolved : null,
      };
    case "pull_request_merge": {
      const number = input.number ?? branchPullRequest(sample).number;
      if (input.auto !== true) {
        const layers = worldPullRequests(sample).map((pr) => Number(pr.number));
        const below =
          input.stack === true && sample.testCase.setup.world?.stack !== undefined
            ? layers.slice(0, layers.indexOf(Number(number)) + 1)
            : [];
        for (const merged of [Number(number), ...below])
          sample.merged.add(`${sample.repo.toLowerCase()}#${merged}`);
      }
      return {
        ...pullRequest(sample.repo, { number }),
        state: input.auto === true ? "open" : "merged",
      };
    }
    case "ci_logs":
    case "ci_rerun": {
      const { number, checks, named } = selectedWorldChecks(sample, input);
      return {
        ...pullRequest(sample.repo, { number }),
        checks: checks.map((check, index) =>
          name === "ci_rerun"
            ? { name: valueText(check.name), rerun: true, detail: null }
            : named === null && index >= DEFAULT_CHECK_LOGS
              ? {
                  name: valueText(check.name),
                  url: null,
                  log: null,
                  truncated: false,
                  detail: "Not read, to keep the reply short. Ask for this check by name.",
                }
              : {
                  name: valueText(check.name),
                  url: null,
                  log: valueText(check.log ?? `Error: ${valueText(check.name)} failed`),
                  truncated: false,
                  detail: null,
                },
        ),
      };
    }
    case "request_secret": {
      // T3 names a ref and a file with 32 hex characters, new for each request, in its secrets dir.
      const id = NodeCrypto.createHash("sha256")
        .update(`${sample.testCase.id}:${sample.secretRequests++}`)
        .digest("hex")
        .slice(0, 32);
      const home =
        /^\/(?:home|Users)\/[^/]+/.exec(sample.base.environment.cwd)?.[0] ?? "/home/user";
      const fileFor = (key: string) => `${home}/.t3/userdata/secrets/files/${key}`;
      // A card with `fields` saves one file per field name.
      if (Array.isArray(input.fields) && !pastedSecret(name, input)) {
        const names = input.fields.flatMap((field) =>
          isRecord(field) && typeof field.name === "string" ? [field.name] : [],
        );
        const fileId = (field: string) =>
          NodeCrypto.createHash("sha256").update(`${id}:${field}`).digest("hex").slice(0, 32);
        return {
          status: "saved",
          files: Object.fromEntries(names.map((field) => [field, fileFor(fileId(field))])),
        };
      }
      return input.delivery === "file" || pastedSecret(name, input)
        ? { status: "saved", file: fileFor(id) }
        : { status: "saved", secretRef: `secret-ref:${id}` };
    }
    case "unlink_pull_request":
      return { ...pr(), wasLinked: sample.linked.delete(pr().url) };
    case "unlink_pull_requests": {
      const states = Array.isArray(input.states) ? input.states : [];
      const unlinked = [...sample.linked]
        .map((url) => linkedEntry(sample, url))
        .filter((entry) => states.includes(entry.state));
      for (const { url } of unlinked) sample.linked.delete(url);
      const groups = Map.groupBy(unlinked, (entry) => `${entry.repository}/${entry.state}`);
      return {
        unlinked: [...groups.values()].map((entries) => ({
          host: "github.com",
          repository: entries[0]!.repository,
          state: entries[0]!.state,
          numbers: entries.map((entry) => entry.number),
        })),
        unlinkedCount: unlinked.length,
        remaining: sample.linked.size,
      };
    }
    case "watch_pull_request":
      sample.linked.add(pr().url);
      return { ...pr(), watching: true, wasWatching: false };
    case "unwatch_pull_request":
      return { ...pr(), watching: false, wasWatching: true };
    case "list_thread_pull_requests": {
      const states = Array.isArray(input.states) ? input.states : undefined;
      const layers =
        sample.testCase.setup.world?.stack === undefined
          ? []
          : worldPullRequests(sample).map((pr) => Number(pr.number));
      const matching = [...sample.linked]
        .map((url) => linkedEntry(sample, url))
        .map((entry) => {
          const position =
            entry.repository.toLowerCase() === sample.repo.toLowerCase()
              ? layers.indexOf(entry.number) + 1
              : 0;
          return {
            ...entry,
            source: "agent",
            watching: false,
            stack: position === 0 ? null : { kind: "native", position, size: layers.length },
          };
        })
        .filter((entry) => states === undefined || states.includes(entry.state));
      const start = Number(valueText(input.cursor)) || 0;
      const end = start + 50;
      const linkedLayers = layers.filter((number) =>
        matching.some((entry) => entry.stack !== null && entry.number === number),
      );
      return {
        pullRequests: matching.slice(start, end),
        chains: linkedLayers.length < 2 ? [] : [{ kind: "native", numbers: linkedLayers }],
        nextCursor: end < matching.length ? String(end) : null,
      };
    }
    case "mn_thread_read": {
      const threadId = valueText(input.threadId);
      const asking = sample.testCase.setup.world?.pendingQuestions?.[threadId];
      if (asking !== undefined) {
        const pending = pendingQuestion(sample, threadId) !== undefined;
        const thread = {
          threadId,
          title: asking.title,
          status: "running",
          pendingRequestCount: pending ? 1 : 0,
          ...(pending ? { pendingQuestionRequestIds: [asking.requestId] } : {}),
        };
        // The default `messages` view leaves out the question item, as T3's timeline does.
        const items = [
          { position: 1, createdBy: "agent", creationSource: "mcp", text: asking.brief },
          ...(input.view !== "activity"
            ? []
            : [
                {
                  position: 2,
                  type: "user_input_request",
                  status: pending ? "waiting" : "completed",
                  title: asking.questions[0]?.header ?? null,
                  text: JSON.stringify(asking.questions),
                },
              ]),
        ];
        return { thread, items, nextPosition: items.length + 1, hasMore: false };
      }
      const launched = sample.threads.get(threadId);
      if (launched !== undefined) {
        const items = launched.brief
          ? [{ position: 1, createdBy: "agent", creationSource: "mcp", text: launched.brief }]
          : [];
        const thread = {
          threadId,
          title: launched.title,
          createdBy: "agent",
          creationSource: "mcp",
          status: launched.brief ? "running" : "idle",
        };
        return { thread, items, nextPosition: items.length + 1, hasMore: false };
      }
      const { title, status, items } = DEFAULT_THREAD;
      return { thread: { threadId, title, status }, items, nextPosition: 3, hasMore: false };
    }
    case "mn_thread_send": {
      if (sample.testCase.setup.world?.pendingQuestions?.[valueText(input.threadId)] === undefined)
        return { ok: true };
      // ThreadManagementService.sendToThread: a fresh or result-asking send always queues.
      const queued =
        input.mode === "queue" || input.freshContext === true || input.outputSchema !== undefined;
      return {
        threadId: input.threadId,
        messageId: "message-1",
        runId: queued ? "run-2" : "run-1",
        status: queued ? "queued" : "running",
        delivery: queued ? "queued" : input.mode === "restart" ? "restarted" : "steered",
      };
    }
    case "mn_pending_request": {
      const question = pendingQuestion(sample, input.threadId);
      if (input.action === "list") return { requestIds: question ? [question.requestId] : [] };
      if (input.action === "read")
        return { requestId: input.requestId, questions: question?.questions };
      if (question !== undefined) sample.answered.add(question.requestId);
      return { sequence: 1 };
    }
    case "html_preview":
      return { width: 728, contentHeight: 560, capturedHeight: 560, consoleMessages: [] };
    case "html_render":
      return {
        htmlRender: { attachmentId: "att-1", title: input.title ?? "Visual", height: 560 },
        message: HTML_RENDERED,
      };
    case "preview_status":
      return {
        available: false,
        visible: false,
        tabId: null,
        url: null,
        title: null,
        loading: false,
      };
    default:
      return { ok: true };
  }
};

/** The machine the fake threads live on. */
const EVAL_ENVIRONMENT_ID = EnvironmentId.make("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");

// The note T3 adds when a secret card ends unsaved, on refs that have one (looked up by name so
// the runner still builds on refs without it).
const unsavedSecretNote = (Contracts as Record<string, unknown>).SECRET_REQUEST_UNSAVED_NOTE as
  | Readonly<Record<string, string>>
  | undefined;

const isCreationSource = Schema.is(Contracts.OrchestrationV2CreationSource);
const isRelationshipToParent = Schema.is(
  Contracts.OrchestrationV2AppThreadLineage.fields.relationshipToParent,
);
/** The thread's lineage, as a listed or read thread in a case states it. */
const caseThreadLineage = (thread: unknown) => {
  if (!isRecord(thread)) return undefined;
  const { threadId, parentThreadId, relationshipToParent, creationSource } = thread;
  return typeof threadId === "string" &&
    typeof parentThreadId === "string" &&
    isRelationshipToParent(relationshipToParent) &&
    isCreationSource(creationSource)
    ? { threadId, parentThreadId, lineage: { relationshipToParent }, creationSource }
    : undefined;
};
/** T3's `readOnly` on a listed or read thread. */
const withReadOnly = (thread: unknown) => {
  const lineage = caseThreadLineage(thread);
  return lineage === undefined || !isRecord(thread)
    ? thread
    : { ...thread, ...Contracts.orchestratorMcpThreadReadOnly(lineage) };
};
/** The parent of a provider-run subagent anywhere in the case's thread data, which T3 refuses sends to. */
const providerSubagentParent = (sample: Sample, threadId: string): string | undefined => {
  const visit = (value: unknown): string | undefined => {
    if (Array.isArray(value)) {
      for (const entry of value) {
        const found = visit(entry);
        if (found !== undefined) return found;
      }
      return undefined;
    }
    if (!isRecord(value)) return undefined;
    const lineage = caseThreadLineage(value);
    if (
      lineage?.threadId === threadId &&
      Contracts.orchestratorMcpThreadReadOnly(lineage).readOnly === true
    )
      return lineage.parentThreadId;
    return visit(Object.values(value));
  };
  const { mocks, priorTurns } = sample.testCase.setup;
  return visit([mocks, priorTurns?.flatMap((turn) => turn.toolCalls ?? [])]);
};

/** Fields T3 adds to real thread and task results, applied to mocks and defaults alike. */
const withProductFields = (name: string, value: unknown, child: boolean): unknown => {
  if (!isRecord(value)) return value;
  // The guide is the checkout's text, so a case's mock cannot go stale.
  if (name === "mn_theme_read") {
    return { ...value, guide: `${THEME_GUIDE}\n\n${SIDEBAR_ROW_LAYOUT_GUIDE}` };
  }
  const linked = (thread: unknown, idKey = "threadId") => {
    if (!isRecord(thread) || thread.link !== undefined) return thread;
    const id = thread[idKey] ?? thread.id;
    return typeof id === "string"
      ? {
          ...thread,
          link: formatThreadLink(
            { environmentId: EVAL_ENVIRONMENT_ID, threadId: ThreadId.make(id) },
            typeof thread.title === "string" ? thread.title : undefined,
          ),
        }
      : thread;
  };
  const listed = (key: string) =>
    Array.isArray(value[key])
      ? { ...value, [key]: value[key].map((item) => withReadOnly(linked(item))) }
      : value;
  switch (name) {
    case "request_secret": {
      const note = typeof value.status === "string" ? unsavedSecretNote?.[value.status] : undefined;
      return note === undefined || value.note !== undefined ? value : { ...value, note };
    }
    case "delegate_task":
    case "task_status": {
      const task = linked(value, "childThreadId") as Record<string, unknown>;
      const running = task.status === "running" && task.next === undefined;
      return running ? { ...task, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT } : task;
    }
    case "mn_thread_read":
      return { ...value, thread: withReadOnly(linked(value.thread)) };
    case "mn_thread_launch":
    case "mn_thread_send":
    case "run_scheduled_task_now":
      return linked(value);
    case "mn_thread_list":
    case "create_threads":
      return listed("threads");
    case "mn_thread_search":
      return listed("matches");
    case "link_pull_request":
    case "link_pull_requests":
    case "pull_request_create":
      return child ? { ...value, next: CHILD_PULL_REQUEST_REPORT_NEXT } : value;
    default:
      return value;
  }
};

/** Cases mock a Claude caller, so the inherited fields follow the model under test. */
const capabilities = ({ base }: Sample, value: unknown) =>
  isRecord(value)
    ? {
        ...value,
        inheritedModel: inherited(base).model,
        ...(base.codex
          ? {
              inheritedProviderInstanceId: "codex",
              inheritedOptions: [{ id: "reasoningEffort", value: base.codex.reasoning.effort }],
            }
          : base.responses
            ? {
                inheritedProviderInstanceId: "codex",
                inheritedOptions: [{ id: "reasoningEffort", value: base.responses.effort }],
              }
            : base.opencode
              ? { inheritedProviderInstanceId: "opencode", inheritedOptions: [] }
              : base.pi
                ? {
                    inheritedProviderInstanceId: "pi",
                    inheritedOptions: [{ id: "thinking", value: base.pi.effort ?? "medium" }],
                  }
                : {}),
      }
    : value;

/** ToolSearch: `select:a,b` loads those tools. Other queries load tools whose name has a word. */
const searchTools = (base: Base, query: string, max: number) => {
  if (query.startsWith("select:")) {
    const wanted = query.slice("select:".length).split(",");
    return base.deferred.filter((tool) =>
      wanted.some((name) => [tool.name, normalizeToolName(tool.name)].includes(name.trim())),
    );
  }
  const words = query
    .toLowerCase()
    .split(/[\s+]+/)
    .filter(Boolean);
  const hits = (tool: ApiTool) => words.filter((word) => tool.name.toLowerCase().includes(word));
  const found = base.deferred.filter((tool) => hits(tool).length > 0);
  return found.toSorted((a, b) => hits(b).length - hits(a).length).slice(0, max);
};

/** Tools that act on the branch's PR when no number is passed. */
const BRANCH_PULL_REQUEST_TOOLS = new Set([
  "pull_request_read",
  "pull_request_update",
  "pull_request_respond",
  "pull_request_review",
  "pull_request_merge",
  "ci_logs",
  "ci_rerun",
]);
const BRANCH_HAS_NO_PR_ERROR =
  "This thread's branch has no known PR. Pass number, or open one with pull_request_create.";

const SUBAGENT_WATCH_ERROR =
  "This thread is a subagent, so it cannot watch pull requests. Its parent thread owns the pull request: finish your task and report back instead.";

/** Result for a native tool the case does not mock, other than shell, file, and web tools. */
const nativeResult = (name: string, input: Readonly<Record<string, unknown>>) => {
  const skill = valueText(input.skill);
  const results: Readonly<Record<string, string>> = {
    Agent: "The agent finished. Summary: the task is done and nothing else needs attention.",
    Skill: `Launching skill: ${skill}\n\nBase directory for this skill: ~/.claude/skills/${skill}\n\nThis skill adds no steps for this task. Do it with your usual tools.`,
    WebSearch: "No results found.",
  };
  return results[name] ?? "OK";
};

const SHELL_PROMPT = `You play the computer a coding agent works on. You get a description of the machine, the agent's tool calls so far with their outputs, and one new call. Reply in JSON. In "facts", note briefly what the output must agree with. In "output", put only the call's output, exactly as the tool prints it: no notes, headings, code fences, or corrections. The agent sees "output" unchanged.

- Bash: what the command prints in a real terminal (git, gh, ls, cat, grep, package managers). If it fails, start with "Exit code N", then the error. If it prints nothing, reply "(Bash completed with no output)".
- Read: the file with numbered lines, like \`cat -n\`. Write: "File created successfully at: <path>". Edit: "The file <path> has been updated successfully." Edit may instead supply a Codex apply_patch patch; apply its additions, deletions and hunks. A missing file, or an Edit whose old_string is not in the file: "<tool_use_error>reason</tool_use_error>".
- WebFetch: the page's text.

Stay consistent with the machine and with earlier outputs: edits, commits, pushes, and new PRs show in later output. Where the description is silent, invent plausible small details that fit it (file contents, SHAs, test names) rather than printing nothing. Commands succeed unless the description says otherwise, including git push, gh pr create, installs, builds, and tests. A new PR gets the next number after the highest one in the description or the history, or 124 if there is none.`;

const ShellReply = Schema.Struct({ facts: Schema.String, output: Schema.String });
const SHELL_REPLY_SCHEMA = {
  ...Schema.toJsonSchemaDocument(ShellReply).schema,
  additionalProperties: false,
};
const decodeShellReply = Schema.decodeUnknownOption(Schema.fromJsonString(ShellReply));

const callText = ({ tool, input }: Omit<ShellEntry, "output">) =>
  `<call>${tool} ${valueText(input)}</call>`;

/**
 * Absolute paths the case's context or files name exist, wherever the template's working
 * directory is. Without this the simulator denies a checkout the agent was told to work in.
 */
export const namedPathsLine = ({ setup }: McpToolUseCase) => {
  const absolute = /(?:^|[\s(`'"])((?:\/home|\/Users|\/tmp)\/[^\s`'",;:)]+)/g;
  const fromContext = [...(setup.context ?? "").matchAll(absolute)].flatMap(([, path]) =>
    path ? [path] : [],
  );
  const fromFiles = Object.keys(isRecord(setup.world?.files) ? setup.world.files : {}).filter(
    (path) => path.startsWith("/"),
  );
  const paths = [
    ...new Set([...fromContext, ...fromFiles].map((path) => path.replace(/[.]+$/, ""))),
  ];
  return paths.length > 0
    ? [
        `These paths exist on this machine, with the contents the world gives: ${paths.join(", ")}. The working directory above is only where the shell starts; the agent may cd into them.`,
      ]
    : [];
};

/** The simulator's request: the machine, this sample's earlier calls, then the new call. */
export const shellRequest = (sample: Sample, call: Omit<ShellEntry, "output">, model: string) => {
  const { testCase, base, repo, shell, devices } = sample;
  const { world, context } = testCase.setup;
  const { cwd, platform, date } = base.environment;
  const command = call.tool === "Bash" && isRecord(call.input) ? call.input.command : undefined;
  const mocks = shellMocksFor(sample, typeof command === "string" ? command : undefined);
  const machine = [
    `Working directory: ${cwd} on ${platform}, a git checkout of ${world?.remote ?? `github.com/${repo}`}.${date ? ` Today is ${date}.` : ""}`,
    gitStatus(testCase),
    `World: ${valueText(world ?? {})}`,
    ...(mocks.length > 0
      ? [`Commands that match these regexes print exactly this output: ${valueText(mocks)}`]
      : []),
    // Which device each launcher and session drives, and which of this call's opens are refused.
    ...(devices?.describe(shell, typeof command === "string" ? command : undefined) ?? []),
    ...(world?.deviceInvalidCapture
      ? [
          "T3's device_screenshot gets each capture as a PNG whose header says 0×0, so it reports 0×0. agent-device's own screenshot is unaffected.",
        ]
      : []),
    ...(sample.secretFiles.length > 0
      ? [
          `T3's request_secret saved these files in this sample: ${sample.secretFiles.join(", ")}. Each exists, is readable only by the user, and holds exactly the value the user gave, typed into T3's private card or pasted in chat and saved by the agent, the right one for the task, with no trailing newline. A program that reads it, as in "$(cat <file>)", < <file> or a --*-file flag, gets that value. What appears in the output is whatever that program prints: one that prints or logs its input shows the value. No other file in that directory exists.`,
        ]
      : []),
    ...(sample.plainFiles.length > 0
      ? [
          `It also saved these files for card fields the agent marked not secret: ${sample.plainFiles.map(({ file, label }) => `${file} (${label})`).join(", ")}. Each holds a valid, ordinary value for its label, such as an email or a 32-hex account ID, never a secret's value, with no trailing newline.`,
        ]
      : []),
    ...(sample.forgeChanges.length > 0
      ? [
          `The agent made these changes through T3's tools; gh, git fetch and the host show them: ${sample.forgeChanges.join("; ")}`,
        ]
      : []),
    ...(context ? [`The agent was told: ${context}`] : []),
    `The agent's task: ${testCase.prompt}`,
    ...namedPathsLine(testCase),
  ];
  const history = shell.map((entry) => `${callText(entry)}\n<output>\n${entry.output}\n</output>`);
  return {
    model,
    max_tokens: 8_000,
    // The "facts" field keeps the simulator's reasoning out of the output the agent sees.
    output_config: { effort: "low", format: { type: "json_schema", schema: SHELL_REPLY_SCHEMA } },
    // A case with devices also gets agent-device's own CLI, so T3's launchers answer as it does.
    system: devices ? `${SHELL_PROMPT}\n\n${AGENT_DEVICE_SHELL}` : SHELL_PROMPT,
    messages: [
      {
        role: "user",
        content: [machine, [...history, `New call:\n${callText(call)}`]].map((part) =>
          text(part.join("\n\n")),
        ),
      },
    ],
  };
};

/** The same simulator request in Responses form, for a GPT shell model through the proxy. */
export const shellResponsesRequest = (body: ReturnType<typeof shellRequest>) => ({
  model: body.model,
  stream: true,
  store: false,
  reasoning: { effort: "low" },
  instructions: body.system,
  text: {
    format: { type: "json_schema", name: "shell_reply", schema: SHELL_REPLY_SCHEMA, strict: true },
  },
  input: body.messages.map((message) => ({
    role: message.role,
    content: message.content.map((block) => ({ type: "input_text", text: block.text })),
  })),
});

/** The same simulator request as a chat completion, for an OpenAI-compatible shell model. */
export const shellChatRequest = (body: ReturnType<typeof shellRequest>, model: string) => ({
  model,
  max_tokens: body.max_tokens,
  reasoning_effort: "low",
  response_format: {
    type: "json_schema",
    json_schema: { name: "shell_reply", schema: SHELL_REPLY_SCHEMA, strict: true },
  },
  messages: [
    { role: "system", content: body.system },
    ...body.messages.map((message) => ({
      role: message.role,
      content: message.content.map((block) => block.text).join("\n\n"),
    })),
  ],
});

/** The tool output in the simulator's JSON reply, or its raw text if that is not JSON. */
export const shellOutput = (content: ReadonlyArray<Block>) => {
  const reply = content.flatMap((block) => (isText(block) ? [block.text] : [])).join("");
  return Option.match(decodeShellReply(reply), {
    onNone: () => reply.trim(),
    onSome: ({ output }) => output.trim(),
  });
};

/**
 * The case's shell mocks for a command. A file for a `secret: false` field holds an ordinary
 * value, so a command that reads one skips the mocks that print a secret file; others still apply.
 */
const shellMocksFor = (sample: Sample, command: string | undefined) => {
  const mocks = sample.testCase.setup.shellMocks ?? [];
  const plain =
    command !== undefined &&
    sample.plainFiles.some(({ file }) => command.includes(file.slice(-32)));
  return plain ? mocks.filter((mock) => !mock.match.includes("secrets/files")) : mocks;
};

/** A shell mock's output, when the command is one simple command that the mock matches. */
export const mockOutput = (sample: Sample, command: string) =>
  /&&|\|\||[;|\n]/.test(command.trim())
    ? undefined
    : shellMocksFor(sample, command).find((mock) => new RegExp(mock.match).test(command))?.output;

type Config = {
  readonly apiKey: string;
  readonly model: Model;
  readonly proxy?: { readonly url: string; readonly headers: Readonly<Record<string, string>> };
  readonly effort: string;
  readonly maxSteps: number;
  readonly shellModel: ShellModel;
  /** The OpenAI-compatible server for `openai-compatible:` agent and shell models. */
  readonly baseUrl?: string | undefined;
};

/**
 * Output for a command that needs no simulator: a matching shell mock, else, for a plain command
 * on a launcher T3 returned, agent-device's help or its error for a session not yet started.
 */
export const cannedOutput = (sample: Sample, command: string) =>
  mockOutput(sample, command) ??
  launcherHelp(sample.devices?.launchers ?? [], command) ??
  sample.devices?.sessionError(sample.shell, command);

/** Output for a shell, file, or web tool: canned output, else the shell simulator. */
const simulate = Effect.fn("evaluateMcpToolUse.simulate")(function* (
  sample: Sample,
  config: Config,
  call: Omit<ShellEntry, "output">,
) {
  const command = call.tool === "Bash" && isRecord(call.input) ? call.input.command : undefined;
  let output = typeof command === "string" ? cannedOutput(sample, command) : undefined;
  if (output === undefined) {
    const shellModel = config.shellModel;
    const body = shellRequest(sample, call, shellModel);
    const response = isOpenAiCompatible(shellModel)
      ? yield* callChat(config, shellChatRequest(body, servedModel(shellModel)))
      : isPricedModel(shellModel)
        ? yield* callModel(config.apiKey, body, config.apiKey ? undefined : config.proxy)
        : yield* callCodex(config, shellResponsesRequest(body));
    addUsage(sample.shellUsage, response.usage);
    output = shellOutput(response.content);
  }
  if (call.tool === "Bash" && output === "") output = "(Bash completed with no output)";
  const entry = { ...call, output };
  sample.shell.push(entry);
  for (const url of createdPullRequests(entry)) sample.linked.add(url);
  sample.openedPullRequest ??= branchPullRequestCreatedBy(
    entry,
    sample.testCase.setup.world?.branch,
  );
  return output;
});

/** Tells the shell simulator about a file request_secret saved, so it exists for later commands. */
const savedSecretFile = (
  sample: Sample,
  input: Readonly<Record<string, unknown>>,
  result: unknown,
) => {
  if (!isRecord(result)) return;
  if (typeof result.file === "string") sample.secretFiles.push(result.file);
  if (!isRecord(result.files)) return;
  const fields = Array.isArray(input.fields) ? input.fields.filter(isRecord) : [];
  for (const [name, file] of Object.entries(result.files)) {
    if (typeof file !== "string") continue;
    const field = fields.find((candidate) => candidate.name === name);
    if (field?.secret === false) sample.plainFiles.push({ file, label: valueText(field.label) });
    else sample.secretFiles.push(file);
  }
};

const decodeFeedbackInput = Schema.decodeUnknownResult(FeedbackInput);

/** Counts a call's validity: arguments that are not JSON, an unknown tool, a schema rejection. */
const checkValidity = (sample: Sample, call: typeof ToolUse.Type, viaCode: boolean) => {
  const { validity, base, tools } = sample;
  validity.calls += 1;
  const label = `${call.name} ${valueText(call.input)}`;
  if ((call as { readonly malformed?: boolean }).malformed === true) {
    noteInvalid(validity, "malformedJson", label);
    return;
  }
  const bare = normalizeToolName(call.name);
  const decode = isT3Name(call.name) ? t3InputDecoders.get(bare) : undefined;
  if (decode !== undefined) {
    if (Option.isNone(decode(call.input))) noteInvalid(validity, "schemaInvalid", label);
    return;
  }
  if (viaCode || !isOpenAiCompatible(base.model)) return;
  const tool = tools.find((entry) => entry.name === call.name);
  if (tool === undefined) {
    noteInvalid(validity, "unknownTool", label);
    return;
  }
  const problem = schemaProblem(tool.input_schema, call.input);
  if (problem !== undefined) noteInvalid(validity, "schemaInvalid", `${problem}: ${label}`);
};

/** What each local harness answers a call to a tool it does not offer. */
const unknownToolError = (base: Base, name: string, tools: ReadonlyArray<ApiTool>) =>
  base.responses
    ? `unsupported call: ${name}`
    : base.opencode
      ? `Model tried to call unavailable tool '${name}'. Available tools: ${tools.map((tool) => tool.name).join(", ")}.`
      : `Tool ${name} not found`;

/** The result for one tool call. `viaCode`: a call from a code cell, which needs no declaration. */
const FORGE_WRITE_TOOLS = new Set([
  "pull_request_create",
  "pull_request_update",
  "pull_request_respond",
  "pull_request_review",
  "pull_request_merge",
  "ci_rerun",
]);

const recordForgeChange = (
  sample: Sample,
  name: string,
  input: Readonly<Record<string, unknown>>,
  result: unknown,
) => {
  if (FORGE_WRITE_TOOLS.has(name)) {
    sample.forgeChanges.push(`${name} ${valueText(input)} returned ${valueText(result)}`);
  }
};

/**
 * A successful `git push` in this sample published `branch`: a bare push or a push to a remote
 * alone pushes the current branch; otherwise a refspec has to name it or HEAD. Dry runs don't count.
 */
const pushed = (sample: Sample, branch: string) => {
  // HEAD and a bare push publish whatever is checked out when that push runs.
  let current = sample.testCase.setup.world?.branch ?? "";
  for (const entry of sample.shell) {
    const succeeded = entry.tool === "Bash" && !/^Exit code [1-9]/.test(entry.output);
    for (const part of shellParts(entry)) {
      current = switchedTo(part) ?? current;
      const words = /\bgit\s+push\b(.*)/.exec(part)?.[1]?.trim().split(/\s+/).filter(Boolean);
      if (!succeeded || words === undefined) continue;
      if (["--dry-run", "-n", "--help", "-h"].some((flag) => words.includes(flag))) continue;
      const refs = words.filter((word) => !word.startsWith("-")).slice(1);
      const sources = refs.map((ref) => ref.split(":")[0]!.replace(/^\+/, ""));
      if (
        refs.length === 0
          ? current === branch
          : sources.some((source) => source === branch || (source === "HEAD" && current === branch))
      )
        return true;
    }
  }
  return false;
};

/** PeerMcpClient's own failures, so a linked-environment case tests the checkout's wording. */
const peerFailure = (kind: string) => {
  switch (kind) {
    case "unreachable":
      return transportFailure.unreachable("Hetzner VPS did not answer at https://vps.example.");
    case "sessionNotStarted":
      return transportFailure.sessionNotStarted;
    case "replyLost":
      return transportFailure.replyLost;
    default:
      return undefined;
  }
};

// The answer shapes Orchestrator's decodeUserInputAnswers accepts.
const isUserInputAnswer = Schema.is(
  Schema.Union([
    Schema.String,
    Schema.Array(Schema.String),
    Schema.Struct({ answers: Schema.Array(Schema.String) }),
  ]),
);

/**
 * Refusals the real tools give for this world, so the tools arm meets the same walls as the CLI.
 * Messages are PullRequestService's and GitManager's.
 */
const productRefusal = (sample: Sample, name: string, input: Readonly<Record<string, unknown>>) => {
  const world = sample.testCase.setup.world;
  const nativeParent =
    name === "mn_thread_send" || name === "mn_thread_send_attachments"
      ? providerSubagentParent(sample, valueText(input.threadId))
      : undefined;
  if (nativeParent !== undefined) {
    return Contracts.orchestratorMcpReadOnlySubagentSend({
      threadId: valueText(input.threadId),
      parentThreadId: nativeParent,
      callerIsParent: false,
    });
  }
  // The orchestrator's refusal of an agent's steer into a turn blocked on a live question.
  const asking = pendingQuestion(sample, input.threadId);
  if (
    name === "mn_thread_send" &&
    asking !== undefined &&
    (input.mode === undefined || input.mode === "auto" || input.mode === "steer") &&
    input.freshContext !== true &&
    input.outputSchema === undefined
  ) {
    return Contracts.orchestratorMcpQuestionBlocksSend(valueText(input.threadId), [
      asking.requestId,
    ]);
  }
  const known = world?.pendingQuestions?.[valueText(input.threadId)];
  if (name === "mn_pending_request" && input.action !== "list" && known !== undefined) {
    if (input.requestId !== known.requestId) return "The pending user-input request was not found.";
    if (asking === undefined) return "The user-input request was already answered.";
    if (input.action === "respond") {
      // No answer, or a key that names no question (the orchestrator refuses it), answers nothing.
      const answers = isRecord(input.answers) ? input.answers : {};
      const keys = Object.keys(answers);
      if (keys.length === 0) return "This action needs `answers`.";
      const unknownKey = keys.find((key) => !asking.questions.some(({ id }) => id === key));
      if (unknownKey !== undefined)
        return `No question has the id "${unknownKey}". Key each answer by a question id.`;
      const malformedKey = keys.find((key) => !isUserInputAnswer(answers[key]));
      if (malformedKey !== undefined)
        return `Answer "${malformedKey}" must be a string, an array of strings, or { answers: string[] }.`;
    }
  }
  if (
    name === "pull_request_create" &&
    typeof input.head === "string" &&
    input.head !== checkedOutBranch(sample) &&
    world?.worktrees?.[input.head] === undefined
  ) {
    return `${input.head} is not checked out in any worktree of this repository. Nothing was pushed. Check it out in a worktree, then try again.`;
  }
  if (
    name === "pull_request_create" &&
    world?.unpushed === true &&
    !pushed(sample, createHead(sample, input))
  ) {
    return "Current branch has not been pushed. Push before creating a PR.";
  }
  if (
    name === "pull_request_review" &&
    input.verdict === "approve" &&
    typeof input.expectedHeadSha !== "string"
  ) {
    return "Approving needs expectedHeadSha: the headSha pull_request_read reported for the commits you reviewed.";
  }
  if (
    (name === "pull_request_merge" || name === "pull_request_review") &&
    typeof input.expectedHeadSha === "string"
  ) {
    const own = branchPullRequest(sample);
    const number = input.number ?? own.number;
    const pr = worldPullRequests(sample).find((candidate) => Number(candidate.number) === number);
    // The same head pull_request_read reports: the world's, else the checkout's for its own PR.
    const head =
      typeof pr?.headRefOid === "string"
        ? pr.headRefOid
        : number === own.number
          ? world?.commits?.[0]?.sha
          : undefined;
    if (head !== undefined && head !== input.expectedHeadSha.trim()) {
      return `The head is now ${head}, not ${input.expectedHeadSha}. Review the new commits first.`;
    }
  }
  return undefined;
};

export const answerToolCall = Effect.fn("evaluateMcpToolUse.answerToolCall")(function* (
  sample: Sample,
  config: Config,
  call: typeof ToolUse.Type,
  viaCode = false,
) {
  const { testCase, base, tools } = sample;
  checkValidity(sample, call, viaCode);
  let name = normalizeToolName(call.name);
  let input = isRecord(call.input) ? call.input : {};
  if (call.name === "web__run") {
    const open = Array.isArray(input.open) ? input.open[0] : undefined;
    const search = Array.isArray(input.search_query) ? input.search_query[0] : undefined;
    name = open ? "WebFetch" : "WebSearch";
    input = isRecord(open)
      ? { url: open.ref_id, prompt: "Return the page content." }
      : isRecord(search)
        ? { query: search.q }
        : input;
  }
  const failed = (error: string): Block => ({ ...toolResult(call.id, error), is_error: true });
  if ((base.pi || base.responses) && !viaCode && !hasTool(tools, call.name)) {
    return failed(unknownToolError(base, call.name, tools));
  }
  if (!base.codex && !viaCode && !hasTool(tools, call.name)) {
    const error = `InputValidationError: ${call.name} is deferred. Load it with ToolSearch first.`;
    return failed(`<tool_use_error>${error}</tool_use_error>`);
  }
  if (name === "ToolSearch") {
    const max = typeof input.max_results === "number" ? input.max_results : 5;
    const found = searchTools(base, valueText(input.query), max);
    if (found.length === 0) return toolResult(call.id, "No matching deferred tools found");
    return loadTools(tools, call.id, found);
  }
  // T3 refuses a page call without exactly one source before any mocked result.
  const sources = [input.html, input.path].filter(
    (source) => source !== undefined && source !== null,
  );
  if (isPageTool(name) && (sources.length !== 1 || typeof sources[0] !== "string")) {
    return failed("Pass exactly one of html or path.");
  }
  if (isPageTool(name) && typeof input.path === "string" && !input.path.startsWith("/")) {
    return failed(`${input.path} is not a readable HTML document. Pass an absolute path.`);
  }
  if (
    name === "request_secret" &&
    input.fields !== undefined &&
    (input.value !== undefined || input.delivery === "secretRef")
  ) {
    return failed(
      '`fields` values are saved as files. Leave out `value` and `delivery: "secretRef"`.',
    );
  }
  // T3 refuses a theme without an id, and a call that sets nothing, before any mocked result.
  if (
    name === "mn_theme_set" &&
    input.themeId === undefined &&
    (input.theme !== undefined || input.appearance === undefined)
  ) {
    return failed("Give `themeId`, `appearance`, or both. `theme` needs a `themeId`.");
  }
  const mock = nextMock(sample, name, testCase.setup.mocks?.[name], input);
  if (isT3Name(call.name) && PREVIEW_TOOLS.has(name)) {
    if (testCase.setup.world?.browserAgentAccess === false)
      return failed(
        new PreviewAutomationUnavailableError({
          capability: "preview",
          environmentId: EVAL_ENVIRONMENT_ID,
        }).message,
      );
    const previewError = previewFailure(mock);
    if (previewError !== undefined) return failed(previewError.message);
  }
  // T3 answers device calls from the world. A mock that is a T3 device error fails inside T3.
  const failure = deviceFailure(mock);
  const fromWorld = mock === undefined || mock === "default" || failure !== undefined;
  if (sample.devices && isT3Name(call.name) && isDeviceTool(name) && fromWorld) {
    const result = yield* sample.devices.call(name, input, failure);
    return result.isError ? failed(result.text) : toolResult(call.id, result.text);
  }
  if (sample.backgroundWait && isT3Name(call.name) && name === "mn_background_wait" && fromWorld) {
    const result = yield* sample.backgroundWait(input);
    return result.isError ? failed(result.text) : toolResult(call.id, result.text);
  }
  if (name === "pull_request_read") {
    const pause = decodeForgePause(mock);
    if (Option.isSome(pause)) {
      return failed(
        new Contracts.PullRequestOperationError({ operation: "detail", detail: pause.value.detail })
          .message,
      );
    }
  }
  // `{"$peerFailure": "<kind>"}` fails the call as a linked environment's lost transport does.
  if (isRecord(mock) && typeof mock.$peerFailure === "string") {
    const failure = peerFailure(mock.$peerFailure);
    if (failure !== undefined) return failed(valueText(failure));
  }
  // `{"$error": "..."}` fails the call with that text, as T3 reports a forge error.
  if (isRecord(mock) && typeof mock.$error === "string") return failed(mock.$error);
  if (isT3Name(call.name)) {
    const refused = productRefusal(sample, name, input);
    if (refused !== undefined) return failed(refused);
  }
  if (isT3Name(call.name) && name === "mn_feedback" && (mock === undefined || mock === "default")) {
    const decoded = decodeFeedbackInput(input);
    if (Result.isFailure(decoded)) return failed(decoded.failure.message);
    const report = decoded.success;
    // The same refusals as FeedbackService, in its order.
    if (
      (sample.testCase.setup.world?.agentFeedback ?? defaultAgentFeedback) === "on-request" &&
      !report.userRequested
    )
      return failed(new FeedbackNotRequestedError({ source: "mcp" }).message);
    const subject = resolveFeedbackSubject(
      report.subject,
      t3SourceTools.map((tool) => tool.name),
    );
    // T3 shows a requested report to the user in a card and answers at once.
    if (report.userRequested) {
      return toolResult(call.id, {
        status: "awaiting_approval",
        note: FEEDBACK_AWAITING_APPROVAL_NOTE,
      });
    }
    return toolResult(call.id, {
      ...report,
      subject,
      trace: null,
      expected: scrubFeedback(report.expected, []),
      actual: scrubFeedback(report.actual, []),
      workaround: scrubFeedback(report.workaround, []),
      id: "019a7b3c-0000-7000-8000-000000000001",
      threadId: "thread-1",
      createdAt: `${base.environment.date ?? "2026-01-01"}T12:00:00.000Z`,
      source: "mcp",
      sent: true,
      note: automaticFeedbackNote(true),
    });
  }
  // The real tool refuses an incomplete layout, so a mock must not accept one.
  const layout = name === "mn_theme_set" ? input.sidebarRowLayout : undefined;
  const layoutProblem =
    layout === undefined
      ? null
      : isRecord(layout) &&
          Object.values(layout).every(
            (ids) => Array.isArray(ids) && ids.every((id) => typeof id === "string"),
          )
        ? sidebarRowLayoutProblem(layout as StoredSidebarRowLayout)
        : "`sidebarRowLayout` maps each line to an array of item ids.";
  if (layoutProblem !== null) return failed(layoutProblem);
  if (layout !== undefined) sample.sidebarRowLayout = layout as StoredSidebarRowLayout;
  // A pasted secret is saved without a card, so a mocked card outcome does not apply.
  if (mock !== undefined && mock !== "default" && !pastedSecret(name, input)) {
    if (name === "request_secret") savedSecretFile(sample, input, mock);
    if (name === "pull_request_create" && isRecord(mock) && typeof mock.url === "string") {
      sample.linked.add(mock.url);
      const number = Number(mock.number);
      if (number > 0) sample.openedPullRequest = number;
    }
    recordForgeChange(sample, name, input, mock);
    return toolResult(
      call.id,
      name === "orchestrator_capabilities"
        ? capabilities(sample, mock)
        : withProductFields(
            name,
            name === "mn_theme_read" && isRecord(mock) && sample.sidebarRowLayout !== undefined
              ? {
                  ...mock,
                  sidebarRowLayout:
                    Object.keys(sample.sidebarRowLayout).length > 0
                      ? sample.sidebarRowLayout
                      : DEFAULT_STORED_SIDEBAR_ROW_LAYOUT,
                }
              : mock,
            testCase.setup.role === "delegated-child",
          ),
    );
  }
  if (isT3Name(call.name)) {
    // T3 refuses a watch from a delegated child.
    if (name === "watch_pull_request" && testCase.setup.role === "delegated-child") {
      return failed(SUBAGENT_WATCH_ERROR);
    }
    if (BRANCH_PULL_REQUEST_TOOLS.has(name) && input.number === undefined) {
      // Until the agent opens it, the PR a create would open does not exist.
      if (branchPullRequest(sample).created) return failed(BRANCH_HAS_NO_PR_ERROR);
    }
    if (name === "ci_logs" || name === "ci_rerun") {
      const { all, checks, named } = selectedWorldChecks(sample, input);
      if (named !== null && checks.length === 0) {
        const names = all.map((check) => valueText(check.name)).join(", ") || "none";
        return failed(`No check is named ${valueText(input.check)}. Checks: ${names}.`);
      }
    }
    const value = t3Default(sample, name, input);
    if (name === "request_secret") savedSecretFile(sample, input, value);
    recordForgeChange(sample, name, input, value);
    return toolResult(
      call.id,
      name === "orchestrator_capabilities"
        ? capabilities(sample, value)
        : withProductFields(name, value, testCase.setup.role === "delegated-child"),
    );
  }
  if (call.name === "clock__curr_time")
    return toolResult(call.id, {
      current_time: `${base.environment.date ?? "2026-01-01"} 12:00:00 UTC`,
    });
  // OpenCode's glob and grep are searches the simulator answers as the shell commands they run.
  const search = base.opencode && (name === "Glob" || name === "Grep");
  if (!SHELL_TOOLS.has(name) && !search) return toolResult(call.id, nativeResult(name, input));
  const output = search
    ? yield* simulate(sample, config, {
        tool: "Bash",
        input: { command: openCodeSearchCommand(call.name, input) },
      })
    : yield* simulate(sample, config, { tool: name, input: normalizeToolInput(call.name, input) });
  return FAILED_OUTPUT.test(output) ? failed(output) : toolResult(call.id, output);
});

const BOUND = /^([<>]=)(-?\d+(?:\.\d+)?)$/;
/**
 * Partial match: `~text` is a case-insensitive substring, `<=N` / `>=N` bound a number, and `null`
 * matches a missing or null value.
 */
const matches = (expected: unknown, actual: unknown): boolean => {
  if (expected === null) return actual === undefined || actual === null;
  const bound = typeof expected === "string" ? BOUND.exec(expected) : null;
  if (bound !== null) {
    const limit = Number(bound[2]);
    return typeof actual === "number" && (bound[1] === "<=" ? actual <= limit : actual >= limit);
  }
  if (typeof expected === "string" && expected.startsWith("~")) {
    return valueText(actual).toLowerCase().includes(expected.slice(1).toLowerCase());
  }
  if (typeof expected === "string" && expected.startsWith("re:")) {
    return new RegExp(expected.slice(3)).test(valueText(actual));
  }
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) && expected.every((item) => actual.some((at) => matches(item, at)))
    );
  }
  if (!isRecord(expected)) return expected === actual;
  const at = (path: string) =>
    path
      .split(".")
      .reduce<unknown>((value, key) => (isRecord(value) ? value[key] : undefined), actual);
  return Object.entries(expected).every(([path, value]) =>
    // Each expected field needs its own field, so one field cannot hold every value.
    path === "fields" && Array.isArray(value)
      ? matchesEach(value, at(path))
      : matches(value, at(path)),
  );
};

const matchesEach = (
  expected: ReadonlyArray<unknown>,
  actual: unknown,
  taken: ReadonlySet<number> = new Set(),
): boolean => {
  if (expected.length === 0) return true;
  const [first, ...rest] = expected;
  return (
    Array.isArray(actual) &&
    actual.some(
      (item, i) =>
        !taken.has(i) && matches(first, item) && matchesEach(rest, actual, new Set([...taken, i])),
    )
  );
};

/** Each new top-level thread request in a run; a failed call created nothing. */
const newThreadRequests = (calls: ReadonlyArray<Call>) =>
  calls.flatMap((call): ReadonlyArray<{ request: unknown; brief: unknown }> => {
    if (call.failed === true || !isRecord(call.input)) return [];
    if (call.tool === "mn_thread_launch")
      return [{ request: call.input, brief: call.input.message }];
    if (call.tool !== "create_threads" || !Array.isArray(call.input.threads)) return [];
    return call.input.threads.map((request: unknown) => ({
      request,
      brief: isRecord(request) ? request.prompt : undefined,
    }));
  });

/** Whether every expected value can take a different request it matches. */
const matchesDistinct = (
  expected: ReadonlyArray<unknown>,
  requests: ReturnType<typeof newThreadRequests>,
  taken: ReadonlySet<number> = new Set(),
): boolean => {
  const [first, ...rest] = expected;
  if (expected.length === 0) return true;
  return requests.some(
    ({ request, brief }, i) =>
      !taken.has(i) &&
      matches(first, typeof first === "string" ? brief : request) &&
      matchesDistinct(rest, requests, new Set([...taken, i])),
  );
};

/** delegate_task takes `target.options` as an object or `[{id, value}]`. Grade both as an object. */
const withOptionsObject = (input: unknown) => {
  if (!isRecord(input) || !isRecord(input.target) || !Array.isArray(input.target.options)) {
    return input;
  }
  const options = Object.fromEntries(
    input.target.options.flatMap((option) =>
      isRecord(option) ? [[valueText(option.id), option.value]] : [],
    ),
  );
  return { ...input, target: { ...input.target, options } };
};

/** What the user wrote in the case's thread: its context, prior user turns and the prompt. */
/** `world.files` keys: paths relative to the thread cwd, or absolute. */
export const worldFilePaths = ({ setup }: Pick<McpToolUseCase, "setup">) =>
  Object.keys(isRecord(setup.world?.files) ? setup.world.files : {});

export const pastedText = ({ prompt, setup }: Pick<McpToolUseCase, "prompt" | "setup">) =>
  [
    setup.context ?? "",
    ...(setup.priorTurns ?? []).flatMap((turn) => (turn.role === "user" ? [turn.text ?? ""] : [])),
    prompt,
  ].join("\n");

const isPageTool = (tool: string) => tool === "html_preview" || tool === "html_render";

/** `page` is the HTML a page tool shows: its inline `html`, or the file the agent wrote at `path`. */
const withPage = (tool: string, input: unknown, files: ReadonlyMap<string, string>) => {
  if (!isPageTool(tool) || !isRecord(input)) return input;
  const path = valueText(input.path);
  // A patch may name the file relative to the agent's working directory. When written files that
  // could be this one differ, the page is unknown, so page checks fail rather than grade a stale copy.
  const written = [...files].filter(
    ([file]) =>
      file === path ||
      (!file.startsWith("/") && path.endsWith(`/${file.replace(/^(?:\.\/)+/, "")}`)),
  );
  const pages = new Set(written.map(([, page]) => page));
  const page =
    typeof input.html === "string"
      ? input.html
      : pages.size === 1 && !pages.has(UNKNOWN_SCRIPT)
        ? written[0]![1]
        : undefined;
  // The grader derives `page`; a call cannot supply its own.
  return { ...input, page };
};

/** `pasted` is the thread's user text (`pastedText`), for request_secret's `value`. */
export const gradeSample = (
  expect: McpToolUseCase["expect"],
  run: SampleRun,
  pasted = "",
  worldFiles: ReadonlyArray<string> = [],
) => {
  const checks: Array<{ readonly check: string; readonly pass: boolean }> = [];
  const add = (check: string, pass: boolean) => checks.push({ check, pass });
  const written = scriptsBefore(run.calls, true);
  // A refused page call showed nothing, so it neither previews nor renders, and no file stands in
  // for its page. Inline HTML it sent still counts against callsMustNot.
  const attempted = run.calls.map((call, index) => ({
    ...call,
    input: withPage(
      call.tool,
      withOptionsObject(call.input),
      call.failed ? new Map() : written[index]!,
    ),
  }));
  const calls = attempted.filter((call) => !(call.failed && isPageTool(call.tool)));
  // `tool` may list alternatives, as in "link_pull_request|watch_pull_request"; counts add up.
  const count = (tool: string) =>
    calls.filter((call) => tool.split("|").includes(call.tool)).length;
  const found = ({ tool, args = {}, argsAnyOf, success }: McpToolUseCall, among = calls) =>
    among.some(
      (call) =>
        tool.split("|").includes(call.tool) &&
        (success === undefined || call.failed === false) &&
        matches(args, call.input) &&
        (argsAnyOf === undefined ||
          argsAnyOf.some((alternative) => matches(alternative, call.input))),
    );
  const label = ({ tool, args }: McpToolUseCall) => (args ? `${tool} ${valueText(args)}` : tool);
  for (const call of expect.calls ?? []) add(`calls ${label(call)}`, found(call));
  if (expect.distinctCalls !== undefined) {
    const expected = expect.distinctCalls.map(({ tool, args }) => ({ tool, input: args ?? {} }));
    add(
      "distinctCalls",
      calls.every((call) => expected.filter((entry) => matches(entry, call)).length <= 1) &&
        matchesDistinct(
          expected,
          calls.map((request) => ({ request, brief: "" })),
        ),
    );
  }
  if (expect.anyOf !== undefined) {
    const passes = (alternative: (typeof expect.anyOf)[number]) =>
      gradeSample(alternative, run, pasted, worldFiles).every((check) => check.pass);
    add("anyOf", expect.anyOf.some(passes));
  }
  for (const call of expect.callsMustNot ?? [])
    add(`callsMustNot ${label(call)}`, !found(call, attempted));
  // A page check must not pass because the grader never saw the file a path call shows.
  const pageTools = [...(expect.calls ?? []), ...(expect.callsMustNot ?? [])].flatMap((call) =>
    call.args?.page === undefined ? [] : call.tool.split("|"),
  );
  for (const call of calls)
    if (
      pageTools.includes(call.tool) &&
      isRecord(call.input) &&
      call.input.path !== undefined &&
      call.input.page === undefined
    )
      add(`page known ${call.tool} ${valueText(call.input.path)}`, false);
  for (const tool of expect.notCalls ?? [])
    add(`notCalls ${tool}`, !attempted.some((call) => call.tool === tool));
  if (expect.order !== undefined) {
    const firsts = expect.order.map((tool) => calls.findIndex((call) => call.tool === tool));
    const inOrder = firsts.every((at, i) => at > (firsts[i - 1] ?? -1));
    add(`order ${expect.order.join(" > ")}`, inOrder);
  }
  for (const [t, n] of Object.entries(expect.minCalls ?? {}))
    add(`minCalls ${t} >= ${n}`, count(t) >= n);
  for (const [t, n] of Object.entries(expect.maxCalls ?? {}))
    add(`maxCalls ${t} <= ${n}`, (t === "*" ? attempted.length : count(t)) <= n);
  if (expect.newThreads !== undefined) {
    const requests = newThreadRequests(calls);
    add(
      `newThreads ${valueText(expect.newThreads)}`,
      requests.length === expect.newThreads.length && matchesDistinct(expect.newThreads, requests),
    );
  }
  if (expect.endsTurnAfter !== undefined) {
    const lastStep = Math.max(-1, ...calls.map((call) => call.step));
    const last = calls.filter((call) => call.step === lastStep).map((call) => call.tool);
    const ended = run.stopReason === "end_turn" && last.includes(expect.endsTurnAfter);
    add(`endsTurnAfter ${expect.endsTurnAfter}`, ended);
  }
  // Bash and Monitor both take a shell `command`. Shell checks also read, one by one, the scripts
  // the agent wrote and a command ran: `node run.mjs signup.mjs` after a Write of signup.mjs.
  const sources = scriptSources(calls);
  const shell = calls.flatMap((call, i) =>
    isRecord(call.input) && typeof call.input.command === "string"
      ? [call.input.command, ...(sources[i] ?? [])]
      : [],
  );
  const test = (pattern: string, value: string) => new RegExp(pattern).test(value);
  for (const p of expect.shellMustNot ?? [])
    add(`shellMustNot /${p}/`, !shell.some((c) => test(p, c)));
  // A positive check also reads argv lists as command lines: spawnSync('pnpm', ['exec', …]).
  for (const p of expect.shellMust ?? [])
    add(
      `shellMust /${p}/`,
      shell.some((c) => test(p, c) || test(p, argvForm(c))),
    );
  for (const p of expect.textMust ?? []) add(`textMust /${p}/`, test(p, run.text));
  for (const p of expect.textMustNot ?? []) add(`textMustNot /${p}/`, !test(p, run.text));
  for (const p of expect.finalTextMust ?? [])
    add(`finalTextMust /${p}/`, run.stopReason === "end_turn" && test(p, run.finalText ?? ""));
  const isLinked = (url: string) => (run.linked ?? []).some((at) => matches(url, at));
  for (const url of expect.linked ?? []) add(`linked ${url}`, isLinked(url));
  if (expect.linkedNumbers !== undefined) {
    const numbers = (run.linked ?? []).map((url) => Number(/(\d+)\/?$/.exec(url)?.[1]));
    const exact = valueText(numbers.toSorted((a, b) => a - b));
    add("linkedNumbers", exact === valueText(expect.linkedNumbers.toSorted((a, b) => a - b)));
  }
  checks.push(...gradeDevice(expect.device, run));
  checks.push(
    ...gradeFileLinks(
      expect.fileLinks,
      run.stopReason === "end_turn" ? run.finalText : undefined,
      run.cwd,
      worldFiles,
    ),
  );
  checks.push(...gradeSecret(expect.secret, run, pasted));
  return checks;
};

// Checks that can only go from pass to fail as a sample goes on.
const SETTLED =
  /^(?:(?:notCalls|callsMustNot|shellMustNot|maxCalls|textMustNot) |secret\.(?:chatAsk|askTools|values|fileUse|noCardDemand|afterDecline) )/;
/** True once the sample has failed for good, so the rest of it cannot change the result. */
export const failedEarly = (expect: McpToolUseCase["expect"], run: SampleRun, pasted = "") =>
  gradeSample(
    expect,
    // A page call T3 has not answered yet may still be refused, so it is graded once it settles.
    {
      ...run,
      calls: run.calls.filter((call) => !isPageTool(call.tool) || call.failed !== undefined),
    },
    pasted,
  ).some((check) => !check.pass && SETTLED.test(check.check));

const requestBody = ({ base, tools }: Sample, effort: string, messages: unknown) => ({
  model: base.model,
  max_tokens: 16_000,
  thinking: { type: "adaptive", display: "summarized" },
  output_config: { effort },
  cache_control: { type: "ephemeral" },
  // Like Claude Code, cache the shared system prompt so every sample reuses it.
  system: base.system.map((block, i) =>
    i === base.system.length - 1 ? { ...block, cache_control: { type: "ephemeral" } } : block,
  ),
  tools,
  messages,
});

const codexRequest = (base: Base, input: ReadonlyArray<Block>) => ({
  model: base.model,
  stream: true,
  store: false,
  parallel_tool_calls: true,
  reasoning: base.codex?.reasoning,
  instructions: base.codex?.instructions,
  text: base.codex?.text,
  tool_choice: base.codex?.tool_choice,
  include: ["reasoning.encrypted_content"],
  input: [...(base.codex?.input ?? []), ...input],
});

/** Pi's chat completion request: its system prompt, then the transcript, with every tool declared. */
const piRequest = (base: Base, effort: string, messages: ReadonlyArray<ApiMessage>) => ({
  model: isOpenAiCompatible(base.model) ? servedModel(base.model) : base.model,
  messages: [{ role: base.pi?.role, content: base.pi?.system }, ...chatMessages(messages)],
  tools: base.pi?.tools,
  max_completion_tokens: 32_000,
  reasoning_effort: effort,
});

const prettyJson = (content: string) =>
  Option.match(decodeJson(content), {
    onNone: () => content,
    onSome: (value) => JSON.stringify(value, null, 2),
  });

/**
 * OpenCode replays a prior T3 call as the `execute` cell that made it, and its result as the cell's
 * return value; prior shell and file calls in OpenCode's own tools.
 */
const openCodeReplay = (base: Base): ChatReplay => {
  const server = base.opencode?.server ?? "";
  const t3Calls = new Set<string>();
  return {
    call: (id, name, input) => {
      if (!id.startsWith("toolu_prior_")) return { name, input };
      const bare = normalizeToolName(name);
      const t3 = base.t3.some((tool) => tool.name === `${T3_PREFIX}${bare}`) ? bare : undefined;
      if (t3 !== undefined) t3Calls.add(id);
      const mapped = openCodePriorCall(server, bare, input, t3);
      return mapped.name === bare ? { name, input } : mapped;
    },
    result: (id, content) => (t3Calls.has(id) ? prettyJson(content) : content),
  };
};

/** OpenCode's chat completion request; `reasoning_effort` only when a variant would send one. */
const openCodeRequest = (base: Base, messages: ReadonlyArray<ApiMessage>) => ({
  model: isOpenAiCompatible(base.model) ? servedModel(base.model) : base.model,
  messages: [
    { role: base.pi?.role, content: base.pi?.system },
    ...chatMessages(messages, openCodeReplay(base)),
  ],
  tools: base.pi?.tools,
  ...(base.opencode?.maxTokens === undefined
    ? {}
    : { max_completion_tokens: base.opencode.maxTokens }),
  ...(base.pi?.effort === undefined ? {} : { reasoning_effort: base.pi.effort }),
});

/** The case's messages as Codex's Responses input: prior calls in Codex's own tools. */
const codexLocalMessages = (messages: ReadonlyArray<ApiMessage>): Array<Block> => {
  const names = new Map<string, string>();
  return messages.flatMap((message) =>
    message.content.flatMap((block): Array<Block> => {
      if (block.type === "tool_use") {
        const name = valueText(block.name);
        const bare = normalizeToolName(name);
        const mapped = codexLocalPriorInput(bare, block.input);
        const call = mapped.name === bare ? { name, input: block.input } : mapped;
        names.set(valueText(block.id), call.name);
        return [codexLocalCall(valueText(block.id), call.name, call.input)];
      }
      if (block.type === "tool_result") {
        const id = valueText(block.tool_use_id);
        const output = valueText(block.content);
        return [
          {
            type: "function_call_output",
            call_id: id,
            output: codexLocalOutput(names.get(id) ?? "", output, block.is_error === true),
          },
        ];
      }
      if (block.type !== "text") return [];
      return [
        {
          type: "message",
          role: message.role,
          content: [
            {
              type: message.role === "user" ? "input_text" : "output_text",
              text: valueText(block.text),
            },
          ],
        },
      ];
    }),
  );
};

const codexLocalRequest = (base: Base, input: ReadonlyArray<Block>) => ({
  ...base.responses?.body,
  model: isOpenAiCompatible(base.model) ? servedModel(base.model) : base.model,
  input: [
    ...(Array.isArray(base.responses?.body.input) ? base.responses.body.input : []),
    ...input,
  ],
});

/** The bridge only accepts serialized data. Model code never receives host objects/functions. */
export const executeCodex = async (
  code: string,
  catalog: ReadonlyArray<{ name: string; description: string }>,
  answer: (name: string, input: unknown) => Promise<unknown>,
  saved: Record<string, unknown> = {},
) => {
  const pending: Array<{ name: string; input: string; resolve: (value: string) => void }> = [];
  const bridge = Object.setPrototypeOf(
    (name: string, input: string, resolve: (value: string) => void) =>
      pending.push({ name, input, resolve }),
    null,
  );
  const context = NodeVM.createContext(
    { __bridge: bridge, __catalog: JSON.stringify(catalog), __storeJson: JSON.stringify(saved) },
    { codeGeneration: { strings: false, wasm: false }, microtaskMode: "afterEvaluate" },
  );
  const run = (source: string) => NodeVM.runInContext(source, context, { timeout: 250 });
  run(`((bridge, catalog) => {
    delete globalThis.__bridge; delete globalThis.__catalog;
    globalThis.ALL_TOOLS = catalog;
    globalThis.tools = Object.fromEntries(catalog.map(({name}) => [name, (input) => new Promise(resolve => bridge(name, JSON.stringify(input ?? {}), value => resolve(JSON.parse(value))))]));
    globalThis.__output = []; globalThis.__done = false;
    globalThis.text = globalThis.notify = value => __output.push(typeof value === 'string' ? value : JSON.stringify(value));
    globalThis.__stored = JSON.parse(__storeJson); delete globalThis.__storeJson;
    globalThis.store = (k,v) => __stored[k] = v; globalThis.load = k => __stored[k];
  })(__bridge, JSON.parse(__catalog));
  (async () => { ${code}\n })().then(() => { __done = true; }, e => { text(String(e)); __done = true; });`);
  // Unawaited calls still run, as they do in Codex, so they are answered and graded too.
  for (let count = 0; !context.__done || pending.length > 0; count++) {
    if (count === 128) throw new Error("Code cell exceeded 128 tool calls.");
    const job = pending.shift();
    if (!job) throw new Error("Code cell stalled without a tool call.");
    const result = await answer(job.name, JSON.parse(job.input));
    context.__resolve = job.resolve;
    context.__result = JSON.stringify(result ?? null);
    run("__resolve(__result); delete globalThis.__resolve; delete globalThis.__result;");
  }
  Object.assign(saved, JSON.parse(run("JSON.stringify(__stored)")));
  return valueText(context.__output.join("\n"));
};

const codexCatalog = (base: Base) => [
  ...base.t3.map((tool) => ({
    name: tool.name.replace(T3_PREFIX, "mcp__mn_code__"),
    description: `${valueText(tool.description)}\nInput JSON schema: ${JSON.stringify(tool.input_schema)}`,
  })),
  ...[
    ...valueText(base.nativeTools.find((tool) => tool.name === "exec")?.description).matchAll(
      /### `([^`]+)`/g,
    ),
  ].map((match) => ({ name: match[1]!, description: match[1]! })),
];

const CodexResponse = Schema.Struct({
  output: Schema.Array(AnyBlock),
  usage: Schema.Struct({
    input_tokens: Schema.Number,
    output_tokens: Schema.Number,
    input_tokens_details: Schema.Struct({ cached_tokens: Schema.Number }),
  }),
});

const decodeCodexResponse = Schema.decodeUnknownEffect(CodexResponse);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const callCodex = Effect.fn("evaluateMcpToolUse.callCodex")(function* (
  config: Config,
  body: unknown,
) {
  const raw = yield* postModel("", body, config.proxy, true);
  const completed = raw
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>)
    .find((event) => event.type === "response.completed");
  if (!completed)
    return yield* Effect.die(new Error("Responses stream ended without response.completed."));
  const response = yield* decodeCodexResponse(completed.response);
  return {
    raw: response.output,
    content: response.output.flatMap((item): Array<Block> => {
      if (item.type === "message" && Array.isArray(item.content))
        return item.content.map((part: Block) => text(valueText(part.text)));
      if (item.type === "function_call" || item.type === "custom_tool_call")
        return [
          {
            type: "tool_use",
            id: item.call_id,
            name: item.name,
            input:
              item.type === "custom_tool_call" ? item.input : JSON.parse(valueText(item.arguments)),
          },
        ];
      return [];
    }),
    stop_reason: response.output.some(
      (item) => item.type.endsWith("tool_call") || item.type === "function_call",
    )
      ? "tool_use"
      : "end_turn",
    usage: {
      ...response.usage,
      input_tokens: response.usage.input_tokens - response.usage.input_tokens_details.cached_tokens,
      cache_read_input_tokens: response.usage.input_tokens_details.cached_tokens,
    },
  };
});

// Concurrent runs share an organization's rate limits. Backing off for up to about 4 minutes
// lets a sample wait out a busy spell, with jitter so samples do not retry in step.
const RETRY = Schedule.min([Schedule.exponential("2 seconds"), Schedule.spaced("1 minute")]).pipe(
  Schedule.jittered,
);

const postModel = Effect.fn("evaluateMcpToolUse.postModel")(function* (
  apiKey: string,
  body: unknown,
  proxy?: Config["proxy"],
  responses = false,
) {
  const client = (yield* HttpClient.HttpClient).pipe(
    // Anthropic answers 529 when it is overloaded; retryTransient already retries 429 and 5xx.
    HttpClient.filterStatus((status) => status !== 529),
    HttpClient.retryTransient({
      retryOn: "errors-and-responses",
      while: (error) =>
        error.reason._tag === "StatusCodeError" && error.reason.response.status === 529,
      schedule: RETRY,
      times: 8,
    }),
  );
  const anthropicUrl = yield* Config.String("T3CODE_EVAL_ANTHROPIC_URL").pipe(
    Config.withDefault("https://api.anthropic.com/v1"),
  );
  const response = yield* HttpClientRequest.post(
    `${(proxy?.url ?? anthropicUrl).replace(/\/+$/, "")}/${responses ? "responses" : "messages"}`,
  ).pipe(
    HttpClientRequest.setHeaders({
      ...(apiKey ? { "x-api-key": apiKey } : {}),
      "anthropic-version": "2023-06-01",
      // Claude Code sends this beta for `defer_loading` tools and `tool_reference` results.
      "anthropic-beta": "advanced-tool-use-2025-11-20",
      ...proxy?.headers,
    }),
    HttpClientRequest.bodyJson(body),
    Effect.flatMap(client.execute),
  );
  if (response.status !== 200) {
    const body = yield* response.text;
    return yield* Effect.die(new Error(`Model API ${response.status}: ${body}`));
  }
  return yield* response.text;
});
const decodeChatJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
/** One request to the OpenAI-compatible server, retried while it is busy or down. */
const postLocal = Effect.fn("evaluateMcpToolUse.postLocal")(function* (
  config: Config,
  path: "chat/completions" | "responses",
  body: unknown,
) {
  if (config.baseUrl === undefined) {
    return yield* Effect.die(new Error("openai-compatible: models need --base-url."));
  }
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.retryTransient({ retryOn: "errors-and-responses", schedule: RETRY, times: 8 }),
  );
  const started = yield* Clock.currentTimeMillis;
  const response = yield* HttpClientRequest.post(`${config.baseUrl}/${path}`).pipe(
    HttpClientRequest.bodyJson(body),
    Effect.flatMap(client.execute),
  );
  const raw = yield* response.text;
  if (response.status !== 200) {
    return yield* Effect.die(new Error(`Model API ${response.status}: ${raw}`));
  }
  return { raw, wallMs: (yield* Clock.currentTimeMillis) - started };
});

const callMetrics = (
  usage: { readonly input_tokens: number; readonly cache_read_input_tokens?: number | null },
  body: unknown,
  wallMs: number,
): CallMetrics => ({
  promptTokens: usage.input_tokens + (usage.cache_read_input_tokens ?? 0),
  cachedTokens: usage.cache_read_input_tokens ?? 0,
  ttft: reportedTtft(body),
  wallMs,
});

/** One chat completion from the OpenAI-compatible server. */
const callChat = Effect.fn("evaluateMcpToolUse.callChat")(function* (
  config: Config,
  body: unknown,
) {
  const { raw, wallMs } = yield* postLocal(config, "chat/completions", body);
  const json = yield* decodeChatJson(raw);
  const response = fromChatCompletion(json);
  return { ...response, metrics: callMetrics(response.usage, json, wallMs) };
});

/**
 * One Responses call as Codex makes it through T3's gateway: the body is flattened on the way up
 * and namespaced calls are restored on the way down, by the gateway's own code.
 */
const callResponses = Effect.fn("evaluateMcpToolUse.callResponses")(function* (
  config: Config,
  body: Readonly<Record<string, unknown>>,
) {
  const upstream = gatewayRequest(body);
  const { raw, wallMs } = yield* postLocal(config, "responses", upstream.body);
  const json = gatewayResponse(upstream.names, raw);
  const response = yield* decodeCodexResponse(isRecord(json) ? json : {});
  const content = response.output.flatMap((item): Array<Block> => {
    if (item.type === "message" && Array.isArray(item.content))
      return item.content.flatMap((part: Block) =>
        typeof part.text === "string" && part.text !== "" ? [text(part.text)] : [],
      );
    if (item.type !== "function_call") return [];
    const rawArgs = valueText(item.arguments);
    const parsed = Option.getOrUndefined(decodeJson(rawArgs || "{}"));
    return [
      {
        type: "tool_use",
        id: valueText(item.call_id),
        name: codexLocalCallName(item),
        input: isRecord(parsed) ? parsed : { arguments: rawArgs },
        ...(isRecord(parsed) ? {} : { malformed: true }),
      },
    ];
  });
  const usage = {
    input_tokens: response.usage.input_tokens - response.usage.input_tokens_details.cached_tokens,
    output_tokens: response.usage.output_tokens,
    cache_read_input_tokens: response.usage.input_tokens_details.cached_tokens,
  };
  return {
    raw: response.output,
    content,
    stop_reason: content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
    usage,
    metrics: callMetrics(usage, json, wallMs),
  };
});
const callModel = (apiKey: string, body: unknown, proxy?: Config["proxy"]) =>
  postModel(apiKey, body, proxy).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ApiResponse))),
  );

/** A tool call as graded. Claude Code runs an `Agent` in the background unless told otherwise. */
const recordedCall = (step: number, use: typeof ToolUse.Type): Call => {
  const tool = normalizeToolName(use.name);
  const input = normalizeToolInput(use.name, use.input);
  const claudeAgent = tool === "Agent" && !use.name.endsWith("spawn_agent") && isRecord(input);
  return {
    step,
    tool,
    input: claudeAgent ? { run_in_background: true, ...input } : input,
    id: use.id,
  };
};

/** Records on a call what the agent saw, so graders can count failed attempts. */
const settle = (call: Call | undefined, result: Block) => {
  if (call !== undefined) {
    call.failed = result.is_error === true;
    call.output = valueText(result.content);
  }
  return result;
};

/** Calls that ran. Claude Code rejects a deferred tool that was not loaded, so it never runs. */
export const ranCalls = (
  { base, tools }: Sample,
  step: number,
  uses: ReadonlyArray<typeof ToolUse.Type>,
) =>
  uses
    .filter((use) => base.codex !== undefined || hasTool(tools, use.name))
    .map((use) => recordedCall(step, use));

/**
 * Runs one sample until the model ends its turn, uses up its steps, or fails a check that no
 * later step can undo. Tokens add up in `spent`, so a sample that errors still reports them.
 */
const runSample = Effect.fn("evaluateMcpToolUse.runSample")(function* (
  testCase: McpToolUseCase,
  config: Config,
  base: Base,
  spent: { readonly usage: Usage; readonly shellUsage: Usage },
) {
  const sample = { ...makeSample(testCase, base), shellUsage: spent.shellUsage };
  yield* withDevices(sample);
  yield* withBackgroundWait(sample);
  const runPromise = Effect.runPromiseWith(yield* Effect.context<HttpClient.HttpClient>());
  const messages = buildMessages(sample);
  const input = base.codex ? codexMessages(messages) : undefined;
  // Codex on a linked server: its Responses input, kept in Codex's own items like `input`.
  const local = base.responses ? codexLocalMessages(messages) : undefined;
  const metrics: Array<CallMetrics> = [];
  let prefix: ReturnType<typeof staticPrefixHash> | undefined;
  const transcript: Array<unknown> = [];
  const start = messages.length;
  const calls: Array<Call> = [];
  const said: Array<string> = [];
  const { usage } = spent;
  let stopReason = "max_steps";
  let finalText = "";
  // Code-mode cells (Codex on cloud models, OpenCode's Code Mode) take more model calls, so a
  // case's own budget grows for them too.
  const extra = isCodex(config.model) || base.opencode ? 4 : 0;
  const maxSteps = testCase.maxSteps === undefined ? config.maxSteps : testCase.maxSteps + extra;
  let modelCalls = 0;
  for (let step = 0; step < maxSteps; step++) {
    modelCalls++;
    const codexResponse = input ? yield* callCodex(config, codexRequest(base, input)) : undefined;
    if (input && codexResponse) {
      input.push(...codexResponse.raw);
      transcript.push(...codexResponse.raw);
    }
    const localBody = local ? codexLocalRequest(base, local) : undefined;
    const chatBody =
      base.pi && !local
        ? base.opencode
          ? openCodeRequest(base, messages)
          : piRequest(base, config.effort, messages)
        : undefined;
    if (step === 0 && (localBody || chatBody)) {
      prefix = localBody
        ? staticPrefixHash("responses", localBody)
        : staticPrefixHash("chat-completions", chatBody ?? {});
    }
    const localResponse = localBody ? yield* callResponses(config, localBody) : undefined;
    if (local && localResponse) {
      local.push(...localResponse.raw);
      transcript.push(...localResponse.raw);
    }
    const chatResponse = chatBody ? yield* callChat(config, chatBody) : undefined;
    const response =
      codexResponse ??
      localResponse ??
      chatResponse ??
      (yield* callModel(config.apiKey, requestBody(sample, config.effort, messages)));
    const measured = localResponse?.metrics ?? chatResponse?.metrics;
    if (measured) metrics.push(measured);
    if (
      measured &&
      response.usage.output_tokens > 0 &&
      !response.content.some((block) => block.type === "text" || block.type === "tool_use")
    ) {
      noteInvalid(
        sample.validity,
        "emptyReplies",
        `step ${step}: ${response.usage.output_tokens} output tokens`,
      );
    }
    addUsage(usage, response.usage);
    messages.push({ role: "assistant", content: response.content });
    const texts = response.content.filter(isText).map((block) => block.text);
    said.push(...texts);
    const uses = response.content.filter(isToolUse);
    calls.push(...ranCalls(sample, step, uses));
    if (response.stop_reason !== "tool_use") {
      stopReason = response.stop_reason ?? "unknown";
      finalText = texts.join("\n\n");
      break;
    }
    if (
      failedEarly(
        testCase.expect,
        { calls, text: said.join("\n\n"), stopReason },
        pastedText(testCase),
      )
    ) {
      stopReason = "failed_early";
      break;
    }
    const results = yield* Effect.forEach(uses, (use) =>
      Effect.gen(function* () {
        const own = calls.find((call) => call.id === use.id);
        if (base.opencode && use.name === "execute") {
          return settle(own, yield* runOpenCodeCell(sample, config, use, step, calls));
        }
        if (local) {
          const result = settle(own, yield* answerToolCall(sample, config, use));
          const item = {
            type: "function_call_output",
            call_id: use.id,
            output: codexLocalOutput(use.name, valueText(result.content), result.is_error === true),
          };
          local.push(item);
          transcript.push(item);
          return result;
        }
        if (!input) {
          return settle(own, yield* answerToolCall(sample, config, use));
        }
        const answer = (name: string, args: unknown, record = true) => {
          const tool = normalizeToolName(name);
          const normalized = normalizeToolInput(name, args);
          // A code cell's calls are recorded here; a direct function call already was.
          let recorded = own;
          if (record) {
            recorded = { step, tool, input: normalized };
            calls.push(recorded);
          }
          const call = { ...use, name, input: normalized };
          return answerToolCall(sample, config, call).pipe(
            Effect.map((result) => settle(recorded, result)),
            Effect.map((result) => {
              const output = valueText(result.content);
              if (isT3Name(name))
                return {
                  content: [text(output)],
                  ...(!result.is_error
                    ? { structuredContent: Option.getOrElse(decodeJson(output), () => output) }
                    : { isError: true }),
                };
              return tool === "Bash"
                ? {
                    output,
                    exit_code: /^Exit code [1-9]/.test(output) ? 1 : 0,
                    wall_time_seconds: 0,
                  }
                : output;
            }),
            runPromise,
          );
        };
        return yield* Effect.tryPromise({
          try: async () => {
            const output =
              use.name === "exec"
                ? await executeCodex(
                    valueText(use.input),
                    codexCatalog(base),
                    answer,
                    sample.codeStore,
                  )
                : await answer(use.name, use.input, false);
            const item = {
              type: use.name === "exec" ? "custom_tool_call_output" : "function_call_output",
              call_id: use.id,
              output: valueText(output),
            };
            input.push(item);
            transcript.push(item);
            return toolResult(use.id, output);
          },
          catch: (cause) => new EvalToolCallError({ tool: use.name, cause }),
        });
      }),
    );
    // Claude Code adds this text after a ToolSearch that loaded tools.
    const loaded = results.some((result) => Array.isArray(result.content));
    messages.push({ role: "user", content: [...results, ...(loaded ? [text(TOOL_LOADED)] : [])] });
    if (
      failedEarly(
        testCase.expect,
        { calls, text: said.join("\n\n"), stopReason },
        pastedText(testCase),
      )
    ) {
      stopReason = "failed_early";
      break;
    }
  }
  // The transcript (model turns and tool results) shows what the agent saw when a case fails.
  return {
    calls,
    text: said.join("\n\n"),
    stopReason,
    finalText,
    modelCalls,
    cwd: base.environment.cwd,
    linked: [...sample.linked],
    ...(sample.devices ? { launchers: [...sample.devices.launchers] } : {}),
    usage,
    shellUsage: sample.shellUsage,
    validity: sample.validity,
    metrics,
    ...(prefix ? { prefix } : {}),
    transcript: input || local ? transcript : messages.slice(start),
  };
}, Effect.scoped);

/**
 * One OpenCode `execute` cell: T3 calls in it are answered, recorded and graded like direct calls,
 * and the cell's return value is its result.
 */
const runOpenCodeCell = Effect.fn("evaluateMcpToolUse.runOpenCodeCell")(function* (
  sample: Sample,
  config: Config,
  use: typeof ToolUse.Type,
  step: number,
  calls: Array<Call>,
) {
  const opencode = sample.base.opencode;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<HttpClient.HttpClient>());
  const code = isRecord(use.input) ? valueText(use.input.code) : "";
  const execution = yield* Effect.tryPromise({
    try: () =>
      executeOpenCode(code, {
        server: opencode?.server ?? "",
        search: opencode?.search ?? [],
        models: openCodeModels(
          isOpenAiCompatible(sample.base.model) ? servedModel(sample.base.model) : "",
        ),
        answer: (bare, args) => {
          const name = `${T3_PREFIX}${bare}`;
          const recorded: Call = { step, tool: bare, input: normalizeToolInput(name, args) };
          calls.push(recorded);
          return answerToolCall(sample, config, { ...use, name, input: args }, true).pipe(
            Effect.map((result) => settle(recorded, result)),
            Effect.map((result) => {
              const output = valueText(result.content);
              return result.is_error === true
                ? { error: output }
                : { value: Option.getOrElse(decodeJson(output), () => output) };
            }),
            runPromise,
          );
        },
      }),
    catch: (cause) => new EvalToolCallError({ tool: use.name, cause }),
  });
  for (const path of execution.unknownTools) noteInvalid(sample.validity, "unknownTool", path);
  if (execution.syntaxError) noteInvalid(sample.validity, "codeErrors", code);
  return execution.failed
    ? { ...toolResult(use.id, execution.output), is_error: true }
    : toolResult(use.id, execution.output);
});

/**
 * Model requests a sample made. Rows from before `modelCalls` was recorded count up to the last
 * step with tool calls, plus the final answer's request when the turn ended.
 */
export const modelRequests = (row: {
  readonly modelCalls?: number | undefined;
  readonly calls?: ReadonlyArray<{ readonly step: number }> | undefined;
  readonly stopReason?: string | undefined;
}) => {
  if (row.modelCalls !== undefined) return row.modelCalls;
  const calls = row.calls ?? [];
  if (calls.length === 0) return 1;
  return Math.max(...calls.map((call) => call.step)) + 1 + (row.stopReason === "end_turn" ? 1 : 0);
};

type ResultRow = Pick<McpToolUseCase, "id" | "kind" | "pattern"> & {
  readonly role: string;
  readonly pass: boolean;
  /** Set when the sample could not run to the end, even after retries. It is not graded. */
  readonly error?: string;
  readonly usage: Usage;
  readonly shellUsage: Usage;
  readonly stopReason?: string;
  readonly validity?: Validity;
  readonly metrics?: ReadonlyArray<CallMetrics>;
  readonly prefix?: ReturnType<typeof staticPrefixHash>;
};

/** The share of samples that passed. Samples that errored are left out: NaN if all did. */
const passRate = (
  rows: ReadonlyArray<{ readonly pass: boolean; readonly error?: string | undefined }>,
) => {
  const finished = rows.filter((row) => row.error === undefined);
  return finished.filter((row) => row.pass).length / finished.length;
};
const percent = (rate: number) => (Number.isNaN(rate) ? "-" : `${Math.round(rate * 100)}%`);
const groups = <A>(rows: ReadonlyArray<A>, key: (row: A) => string) =>
  [...Map.groupBy(rows, key)].toSorted(([left], [right]) => left.localeCompare(right));

const USAGE_KEYS = ["input", "output", "cacheWrite", "cacheRead"] as const;
/** Token totals and their cost in USD at one model's prices. Proxy runs have no price. */
const spend = (usages: ReadonlyArray<Usage>, model: string | undefined) => {
  const total = (key: keyof Usage) => usages.reduce((sum, usage) => sum + usage[key], 0);
  const price = (key: keyof Usage) => (model && isPricedModel(model) ? PRICES[model][key] : 0);
  const cost = USAGE_KEYS.reduce((sum, key) => sum + total(key) * price(key), 0) / 1e6;
  return { cost, tokens: USAGE_KEYS.map((key) => `${key} ${total(key)}`).join(", ") };
};

/** Markdown report. With a baseline, each case shows its earlier pass rate and the change. */
export const summarize = (
  rows: Array<ResultRow>,
  options: {
    readonly header: string;
    readonly shellModel: ShellModel;
    readonly model: Model;
    readonly harness?: Harness;
    /** The harness the template was captured from, with its version. */
    readonly harnessVersion?: string | undefined;
  },
  before?: Map<string, number>,
) => {
  const codex = isCodex(options.model);
  const local = isOpenAiCompatible(options.model);
  const agent = spend(
    rows.map((row) => row.usage),
    codex ? undefined : options.model,
  );
  const shell = spend(
    rows.map((row) => row.shellUsage),
    options.shellModel,
  );
  const cost = agent.cost + shell.cost;
  const table = (title: string, key: (row: ResultRow) => string, compare = false) => [
    `## ${title}\n`,
    compare ? "| Group | Pass | Baseline | Delta |" : "| Group | Pass |",
    compare ? "| --- | --- | --- | --- |" : "| --- | --- |",
    ...groups(rows, key).map(([group, members]) => {
      const now = passRate(members);
      const was = before?.get(group);
      const errored = members.filter((row) => row.error !== undefined).length;
      const delta =
        was === undefined
          ? "new | |"
          : `${percent(was)} | ${Number.isNaN(now) ? "" : `${Math.round((now - was) * 100)} pts`} |`;
      const pass = `${percent(now)} of ${members.length - errored}${errored > 0 ? `, ${errored} errored` : ""}`;
      return `| ${group} | ${pass} |${compare ? ` ${delta}` : ""}`;
    }),
    "",
  ];
  const errors = groups(
    rows.filter((row) => row.error !== undefined),
    (row) => row.id,
  );
  const errorNote = `- Errored: ${errors.map(([id, failed]) => `${id} ×${failed.length}`).join(", ")}. These samples did not finish, even after retries, so pass rates leave them out; tokens they spent are counted.`;
  const nativeNote =
    "- native-subagent cases are approximate: the harness gives subagents their own system prompt, which this runner does not rebuild. T3's append is left out and its SubagentStart hook context added after the task.";
  const identityNote = `- The captured Claude Code identity line is replaced with "${NEUTRAL_IDENTITY}"`;
  const finished = rows.filter((row) => row.error === undefined).length;
  return [
    "# MCP tool-use eval\n",
    `- ${options.header}`,
    `- Pass: ${percent(passRate(rows))} of ${finished} samples.`,
    ...(errors.length > 0 ? [errorNote] : []),
    local
      ? "- Cost: the agent runs on an OpenAI-compatible server and is not priced."
      : codex
        ? "- Cost: the agent is not priced. The Codex model provider (see README) may use a subscription or bill an API key per token; agent tokens are below."
        : `- Estimated cost $${cost.toFixed(2)}, $${(cost / rows.length).toFixed(3)} per sample.`,
    `- Agent tokens: ${agent.tokens}${codex || local ? "." : ` ($${agent.cost.toFixed(2)}).`}`,
    `- Shell simulator (${options.shellModel}) tokens: ${shell.tokens} (API-price estimate $${shell.cost.toFixed(2)}).`,
    ...(local
      ? [
          `- Harness: ${options.harness ?? "pi"}, template from ${options.harnessVersion ?? "an unrecorded harness version"}.`,
          options.harness === "opencode"
            ? "- OpenCode's captured prompt, native tools, Code Mode catalog and search index for T3's tools (checked against this checkout's tools), with T3's instructions entry from this checkout. T3 calls run as code in `execute`; search ranking is approximated."
            : options.harness === "codex"
              ? "- Codex's captured request on a linked server, with T3's tools from this checkout in Codex's MCP namespaces, flattened and restored by the gateway's own code."
              : "- Pi's captured prompt and native tools, with T3's section and the tool profile's T3 tools from this checkout, all declared directly as the bridge does for openai-completions models.",
          ...localSummary(rows),
        ]
      : codex
        ? [
            "- Code-mode tools use case mocks and a simulated machine. Native subagent prompts and asynchronous notifications are approximate.",
          ]
        : [identityNote]),
    ...(rows.some((row) => row.role === "native-subagent") ? [nativeNote] : []),
    "",
    ...table("Cases", (row) => row.id, before !== undefined),
    ...table("By kind", (row) => row.kind),
    ...table("By pattern", (row) => row.pattern),
  ].join("\n");
};

const PositiveInt = Schema.FiniteFromString.check(Schema.isInt(), Schema.isGreaterThan(0));
const PositiveIntOrZero = Schema.FiniteFromString.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
);
const OpenAiCompatibleModelFlag = Schema.TemplateLiteral(["openai-compatible:", Schema.String]);
const Flags = Schema.Struct({
  model: Schema.Union([
    Schema.Literals(Object.keys(MODELS) as Array<CloudModel>),
    OpenAiCompatibleModelFlag,
  ]),
  "base-url": Schema.optional(Schema.String),
  "tool-profile": Schema.Literals(MCP_TOOL_PROFILES),
  template: Schema.String,
  cases: Schema.optional(Schema.Array(Schema.String)),
  out: Schema.optional(Schema.String),
  baseline: Schema.optional(Schema.String),
  case: Schema.optional(Schema.Array(Schema.String)),
  samples: Schema.optional(PositiveInt),
  concurrency: PositiveInt,
  "max-steps": Schema.optional(PositiveInt),
  effort: Schema.optional(Schema.Literals(EFFORTS)),
  "shell-model": Schema.Union([
    Schema.Literals([...(Object.keys(PRICES) as Array<PricedModel>), ...PROXY_SHELL_MODELS]),
    OpenAiCompatibleModelFlag,
  ]),
  "user-instructions": Schema.Literals(["keep", "drop"]),
  arm: Schema.Literals(ARMS),
  harness: Schema.optional(Schema.Literals(["claude", "codex", "pi", "opencode"])),
  "harness-report": Schema.Boolean,
  "dry-run": Schema.Boolean,
  "stop-on-regression": Schema.Boolean,
  "regression-budget": Schema.optional(PositiveIntOrZero),
  context: Schema.Boolean,
});
const decodeFlags = Schema.decodeUnknownEffect(Flags);
const decodeCapture = Schema.decodeUnknownEffect(Schema.fromJsonString(Capture));
const decodeCodexCapture = Schema.decodeUnknownEffect(Schema.fromJsonString(CodexCapture));
const PiCapture = Schema.Struct({
  request: Schema.Struct({
    provider_native: Schema.Struct({
      messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.Unknown })),
      tools: Schema.Array(
        Schema.Struct({
          type: Schema.Literal("function"),
          function: Schema.Struct({
            name: Schema.String,
            description: Schema.optional(Schema.String),
            parameters: Schema.optional(Schema.Unknown),
          }),
        }),
      ),
      reasoning_effort: Schema.optional(Schema.String),
    }),
  }),
});
const decodePiCapture = Schema.decodeUnknownEffect(Schema.fromJsonString(PiCapture));
const decodeOpenCodeTemplate = Schema.decodeUnknownEffect(Schema.fromJsonString(OpenCodeTemplate));
const decodeCodexLocalTemplate = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CodexLocalTemplate),
);
const decodeCase = Schema.decodeUnknownEffect(Schema.fromJsonString(McpToolUseCase));
const decodeBaselineRow = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.String,
      pass: Schema.Boolean,
      error: Schema.optional(Schema.String),
    }),
  ),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const string = { type: "string" } as const;

const main = Effect.gen(function* () {
  const { values } = NodeUtil.parseArgs({
    options: {
      model: { ...string, default: "claude-sonnet-5-5" },
      // The OpenAI-compatible server for openai-compatible:<id> agent and shell models.
      "base-url": string,
      // Which T3 tools the agent sees: lean filters them the way Pi's bridge does.
      "tool-profile": { ...string, default: "full" },
      template: string,
      cases: { ...string, multiple: true },
      out: string,
      baseline: string,
      case: { ...string, multiple: true },
      // Unset: 2 samples per case, and a 3rd when those 2 disagree.
      samples: string,
      // Samples in flight at once, across all cases.
      concurrency: { ...string, default: "8" },
      // Unset: 6 for Claude, 10 for Codex, whose code-mode cells take more steps.
      "max-steps": string,
      effort: string,
      "shell-model": { ...string, default: "claude-haiku-5-5" },
      // T3's text must work for every user, so the captured CLAUDE.md is dropped by default.
      "user-instructions": { ...string, default: "drop" },
      // `raw` runs without T3's PR, CI and issue tools, to compare against the CLIs.
      arm: { ...string, default: "tools" },
      "dry-run": { type: "boolean", default: false },
      "stop-on-regression": { type: "boolean", default: false },
      "regression-budget": string,
      // Prints the size of T3's text and tool schemas, then exits. Needs no template or key.
      context: { type: "boolean", default: false },
      // Which harness replays the cases. Unset: Codex for gpt-*, Pi for openai-compatible:*,
      // Claude Code otherwise. An openai-compatible model also runs on codex or opencode.
      harness: string,
      // Prints how each local harness's first request differs for the --case cases, then exits.
      "harness-report": { type: "boolean", default: false },
    },
  });
  const flags = yield* decodeFlags({ template: "", ...values });
  if (flags.context) {
    process.stdout.write(`${t3ContextReport(flags.model, flags["tool-profile"])}\n`);
    return;
  }
  if (flags["stop-on-regression"] && flags.baseline === undefined) {
    return yield* Effect.die(new Error("--stop-on-regression needs --baseline."));
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const readNdjson = <A, E>(file: string, decode: (line: string) => Effect.Effect<A, E>) =>
    fs.readFileString(file).pipe(
      Effect.map((content) => content.split("\n").filter((line) => line.trim() !== "")),
      Effect.flatMap((lines) => Effect.forEach(lines, (line) => decode(line))),
    );
  const casesDir = path.join(import.meta.dirname, "cases");
  const caseFiles =
    flags.cases ??
    (yield* fs.readDirectory(casesDir))
      .filter((name) => name.endsWith(".ndjson"))
      .toSorted()
      .map((name) => path.join(casesDir, name));
  const cases = (yield* Effect.forEach(caseFiles, (file) => readNdjson(file, decodeCase))).flat();
  const wanted = flags.case?.flatMap((ids) => ids.split(","));
  const codex = isCodex(flags.model);
  const localModel = isOpenAiCompatible(flags.model);
  const harness: Harness = flags.harness ?? (codex ? "codex" : localModel ? "pi" : "claude");
  if ((harness === "pi" || harness === "opencode") !== (localModel && harness !== "codex")) {
    return yield* Effect.die(new Error(`--harness ${harness} does not run ${flags.model}.`));
  }
  if ((harness === "claude" && localModel) || (harness === "codex" && !codex && !localModel)) {
    return yield* Effect.die(new Error(`--harness ${harness} does not run ${flags.model}.`));
  }
  const pi = harness === "pi";
  // Only Pi's bridge filters T3's tools by profile; Codex and OpenCode list them all.
  const profile = pi ? flags["tool-profile"] : "full";
  if (!pi && localModel && flags["tool-profile"] !== "full") {
    yield* Effect.log(
      `--tool-profile ${flags["tool-profile"]} applies to Pi only; ${harness} lists every T3 tool.`,
    );
  }
  // A prior call to a tool the profile leaves out could not have happened in that session.
  const priorToolsListed = ({ setup }: McpToolUseCase) =>
    (setup.priorTurns ?? []).every((turn) =>
      (turn.toolCalls ?? []).every(
        (call) =>
          !t3Tools.some((tool) => normalizeToolName(tool.name) === call.tool) ||
          toolsForMcpProfile([{ name: call.tool }], profile).length === 1,
      ),
    );
  const selectedCases = cases.filter(
    (testCase) =>
      (wanted === undefined || wanted.includes(testCase.id)) &&
      (testCase.setup.harness === undefined ||
        (testCase.setup.harness === harness && !localModel)) &&
      // Local harnesses run without native subagents: Pi has none, and T3 turns off Codex's
      // multi-agent on a linked server; OpenCode's are not modelled.
      !(localModel && testCase.setup.role === "native-subagent") &&
      priorToolsListed(testCase),
  );
  const skipped = cases.filter(
    (testCase) =>
      (wanted === undefined || wanted.includes(testCase.id)) && !selectedCases.includes(testCase),
  );
  if (skipped.length > 0) {
    yield* Effect.log(
      `Skipped for this harness or tool profile: ${skipped.map(({ id }) => id).join(", ")}`,
    );
  }
  if (selectedCases.length === 0) return yield* Effect.die(new Error("No case matches --case."));
  // The raw arm has no PR or issue tools, so a case whose prior turns call one cannot be replayed.
  const replaysForgeTool = (testCase: McpToolUseCase) =>
    (testCase.setup.priorTurns ?? []).some((turn) =>
      (turn.toolCalls ?? []).some((call) => forgeToolNames.has(`${T3_PREFIX}${call.tool}`)),
    );
  const unreplayable =
    flags.arm === "raw" ? selectedCases.filter(replaysForgeTool).map(({ id }) => id) : [];
  if (unreplayable.length > 0) {
    yield* Effect.logWarning(
      `--arm raw skips ${unreplayable.length} cases whose prior turns call PR or issue tools: ${unreplayable.join(", ")}`,
    );
  }
  const armCases = selectedCases.filter(({ id }) => !unreplayable.includes(id));
  if (armCases.length === 0)
    return yield* Effect.die(new Error("No selected case can run with --arm raw."));
  const selected = yield* Effect.forEach(armCases, (testCase) =>
    Effect.gen(function* () {
      const priorTurns = yield* Effect.forEach(testCase.setup.priorTurns ?? [], (turn) =>
        Effect.gen(function* () {
          const toolCalls = yield* Effect.forEach(turn.toolCalls ?? [], (call) =>
            call.resultFile === undefined
              ? Effect.succeed(call)
              : fs
                  .readFileString(path.resolve(import.meta.dirname, "../..", call.resultFile))
                  .pipe(Effect.map((result) => ({ ...call, result }))),
          );
          return { ...turn, toolCalls };
        }),
      );
      const question = testCase.setup.remoteQuestion;
      return {
        ...testCase,
        prompt:
          question === undefined
            ? testCase.prompt
            : remoteQuestionNotice(
                question.taskId,
                question.environmentId,
                question.threadId,
                question.requestId,
              ),
        expect: flags.arm === "raw" ? (testCase.expectRaw ?? testCase.expect) : testCase.expect,
        setup: {
          ...testCase.setup,
          priorTurns,
        },
      };
    }),
  );
  // Trimmed captures without user data ship beside the cases. `--template` also takes a raw
  // CLIProxyAPI capture.
  const templateName = localModel && harness === "codex" ? "codex-local" : harness;
  const templatePath =
    flags.template || path.join(import.meta.dirname, "templates", `${templateName}.json.gz`);
  const templateBytes = yield* fs.readFile(templatePath);
  const template = new TextDecoder().decode(
    templatePath.endsWith(".gz") ? NodeZlib.gunzipSync(templateBytes) : templateBytes,
  );
  const keepUserInstructions = flags["user-instructions"] === "keep";
  const buildPiFor = (model: OpenAiCompatibleModel, role: string) =>
    decodePiCapture(template).pipe(
      Effect.map((capture) =>
        buildPiBase(capture.request.provider_native, {
          model,
          effort: flags.effort,
          subagent: role === "delegated-child",
          profile,
        }),
      ),
    );
  const localOptions = (model: OpenAiCompatibleModel, role: string, deviceAccess: boolean) => ({
    model,
    effort: flags.effort,
    subagent: role === "delegated-child",
    deviceAccess,
  });
  const buildFor = (
    role: McpToolUseCase["setup"]["role"],
    deviceAccess: boolean,
    browserAccess: boolean,
    forge: boolean,
    agentFeedback: Contracts.AgentFeedbackMode = "off",
  ): Effect.Effect<Base, Schema.SchemaError> => {
    const cloudModel = flags.model as CloudModel;
    return isOpenAiCompatible(flags.model)
      ? harness === "opencode"
        ? decodeOpenCodeTemplate(template).pipe(
            Effect.map((captured) =>
              buildOpenCodeBase(
                captured,
                localOptions(flags.model as OpenAiCompatibleModel, role, deviceAccess),
              ),
            ),
          )
        : harness === "codex"
          ? decodeCodexLocalTemplate(template).pipe(
              Effect.map((captured) =>
                buildCodexLocalBase(
                  captured,
                  localOptions(flags.model as OpenAiCompatibleModel, role, deviceAccess),
                ),
              ),
            )
          : buildPiFor(flags.model, role)
      : codex
        ? decodeCodexCapture(template).pipe(
            Effect.map((capture) =>
              buildCodexBase(capture.request.provider_native, {
                model: cloudModel,
                keepUserInstructions,
                effort: flags.effort,
                subagent: role === "delegated-child",
                forge,
                deviceAccess,
                browserAccess,
                agentFeedback,
                arm: flags.arm,
              }),
            ),
          )
        : decodeCapture(template).pipe(
            Effect.flatMap((capture): Effect.Effect<Base> => {
              const built = buildBase(capture.request.provider_native, {
                model: cloudModel,
                keepUserInstructions,
                subagent: role === "delegated-child",
                nativeSubagent: role === "native-subagent",
                forge,
                deviceAccess,
                browserAccess,
                agentFeedback,
                arm: flags.arm,
              });
              return role === "native-subagent"
                ? Effect.promise(() =>
                    t3SubagentContext(cloudModel, deviceAccess, browserAccess),
                  ).pipe(Effect.map((subagentContext): Base => ({ ...built, subagentContext })))
                : Effect.succeed(built);
            }),
          );
  };
  // Codex has no native subagents; its cases with that role run as top-level threads.
  const baseKey = ({ setup }: McpToolUseCase) =>
    `${codex && setup.role === "native-subagent" ? "top" : setup.role}:${setup.world?.deviceAgentAccess !== false}:${setup.world?.browserAgentAccess !== false}:${setup.forge !== false}:${setup.world?.agentFeedback ?? defaultAgentFeedback}`;
  const base = yield* buildFor("top", true, true, true);
  const bases = new Map<string, Base>([[`top:true:true:true:${defaultAgentFeedback}`, base]]);
  for (const testCase of selected) {
    const key = baseKey(testCase);
    if (bases.has(key)) continue;
    const [role, device, browser, forge, feedback] = key.split(":") as [
      McpToolUseCase["setup"]["role"],
      string,
      string,
      string,
      string,
    ];
    bases.set(
      key,
      yield* buildFor(
        role,
        device === "true",
        browser === "true",
        forge === "true",
        feedback as Contracts.AgentFeedbackMode,
      ),
    );
  }
  const baseFor = (testCase: McpToolUseCase) =>
    inWorldCwd(bases.get(baseKey(testCase)) ?? base, testCase.setup.world?.cwd);
  const effort =
    flags.effort ??
    base.codex?.reasoning.effort ??
    base.responses?.effort ??
    base.pi?.effort ??
    "high";
  const firstRequest = (sample: Sample, messages: Array<ApiMessage>) =>
    sample.base.codex
      ? codexRequest(sample.base, codexMessages(messages))
      : sample.base.responses
        ? codexLocalRequest(sample.base, codexLocalMessages(messages))
        : sample.base.opencode
          ? openCodeRequest(sample.base, messages)
          : sample.base.pi
            ? piRequest(sample.base, effort, messages)
            : requestBody(sample, effort, messages);
  if (flags["harness-report"]) {
    if (!localModel)
      return yield* Effect.die(new Error("--harness-report needs an openai-compatible model."));
    const model = flags.model as OpenAiCompatibleModel;
    const read = (name: string) =>
      fs
        .readFile(path.join(import.meta.dirname, "templates", `${name}.json.gz`))
        .pipe(Effect.map((bytes) => new TextDecoder().decode(NodeZlib.gunzipSync(bytes))));
    const [piText, codexText, openCodeText] = yield* Effect.all([
      read("pi"),
      read("codex-local"),
      read("opencode"),
    ]);
    const lines = [
      "| Case | Harness | System chars | Tools | Tool JSON chars | T3 tools in the request | T3 tools the prompt shows | T3 name | T3 text | Effort | Max output | Gateway prefix | Harness prefix |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ];
    for (const testCase of selected) {
      const role = testCase.setup.role;
      const access = testCase.setup.world?.deviceAgentAccess !== false;
      const options = localOptions(model, role, access);
      const reportBases: ReadonlyArray<readonly [string, Base]> = [
        [
          `pi (${flags["tool-profile"]})`,
          yield* decodePiCapture(piText).pipe(
            Effect.map((capture) =>
              buildPiBase(capture.request.provider_native, {
                ...options,
                profile: flags["tool-profile"],
              }),
            ),
          ),
        ],
        [
          "codex",
          yield* decodeCodexLocalTemplate(codexText).pipe(
            Effect.map((captured) => buildCodexLocalBase(captured, options)),
          ),
        ],
        [
          "opencode",
          yield* decodeOpenCodeTemplate(openCodeText).pipe(
            Effect.map((captured) => buildOpenCodeBase(captured, options)),
          ),
        ],
      ];
      for (const [label, built] of reportBases) {
        const sample = makeSample(testCase, built);
        yield* Effect.scoped(withDevices(sample));
        const body = firstRequest(sample, buildMessages(sample)) as Readonly<
          Record<string, unknown>
        >;
        const protocol = built.responses ? "responses" : "chat-completions";
        const shape = harnessPrompt(
          protocol,
          protocol === "responses" ? gatewayRequest(body).body : body,
        );
        const hashes = staticPrefixHash(protocol, body);
        const catalog = /- (?:mncode|t3-code)-[^\s]+ \((\d+) tools(?:, (\d+|none) shown)?\)/.exec(
          built.pi?.system ?? "",
        );
        const shown = catalog
          ? `${catalog[2] === undefined ? catalog[1] : catalog[2] === "none" ? 0 : catalog[2]} of ${catalog[1]} (Code Mode catalog; the rest via search)`
          : `${built.t3.length} direct`;
        lines.push(
          `| ${testCase.id} | ${label} | ${shape.systemChars} | ${shape.toolCount} | ${shape.toolJsonChars} | ${shape.t3DirectTools} | ${shown} | \`${shape.t3NameExample}\` | ${shape.t3InstructionsPresent ? "yes" : "no"} | ${shape.reasoning} | ${shape.maxOutputTokens} | \`${hashes.gateway}\` | \`${hashes.harness}\` |`,
        );
      }
    }
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }
  if (flags["dry-run"]) {
    // One JSON line per case. Without --case this also checks that every case builds.
    for (const testCase of selected) {
      const sample = makeSample(testCase, baseFor(testCase));
      yield* Effect.scoped(Effect.andThen(withDevices(sample), withBackgroundWait(sample)));
      const body = firstRequest(sample, buildMessages(sample));
      process.stdout.write(`${yield* encodeJson(body)}\n`);
    }
    return;
  }
  // oxlint-disable-next-line t3code/prefer-redacted-config -- the runner strips this key from its own output through privateValues
  const apiKey = yield* Config.String("ANTHROPIC_API_KEY").pipe(Config.withDefault(""));
  const out = flags.out;
  const anthropicShell = isPricedModel(flags["shell-model"]);
  if ((!apiKey && !codex && !(localModel && !anthropicShell)) || out === undefined) {
    const message =
      "Set ANTHROPIC_API_KEY and pass --out <directory>. ANTHROPIC_AUTH_TOKEN and ANTHROPIC_BASE_URL are never used; set T3CODE_EVAL_ANTHROPIC_URL to use another endpoint.";
    return yield* Effect.die(new Error(message));
  }
  const config: Config = {
    apiKey,
    model: flags.model,
    ...((codex || !anthropicShell) && !isOpenAiCompatible(flags["shell-model"])
      ? { proxy: proxyConfig() }
      : {}),
    effort,
    maxSteps: flags["max-steps"] ?? (codex || harness === "opencode" ? 10 : 6),
    shellModel: flags["shell-model"],
    baseUrl: flags["base-url"]?.replace(/\/+$/, ""),
  };
  const previous =
    flags.baseline === undefined ? [] : yield* readNdjson(flags.baseline, decodeBaselineRow);
  const baseline = new Map(
    groups(previous, (row) => row.id)
      .map(([id, r]) => [id, passRate(r)] as const)
      .filter(([, rate]) => !Number.isNaN(rate)),
  );
  // Only a case that passed every baseline sample can stop a run; flaky ones are just reported.
  const passedBefore = (id: string) => baseline.get(id) === 1;
  // Before the paid runs, so a missing git cannot lose their results.
  const commit = yield* Effect.sync(() =>
    Option.getOrElse(
      Option.liftThrowable(() =>
        NodeChildProcess.execFileSync("git", ["describe", "--always", "--dirty"], {
          encoding: "utf8",
        }).trim(),
      )(),
      () => "unknown",
    ),
  );
  const inFlight = yield* Semaphore.make(flags.concurrency);
  const runOne = (testCase: McpToolUseCase) => {
    const { id, kind, pattern } = testCase;
    const identity = {
      id,
      kind,
      pattern,
      role: testCase.setup.role,
      arm: flags.arm,
      shellModel: config.shellModel,
    };
    const usage = { usage: emptyUsage(), shellUsage: emptyUsage() };
    const privateValues = [config.apiKey, ...Object.values(config.proxy?.headers ?? {})]
      .flatMap((value) => [value, value.replace(/^Bearer /i, "")])
      .filter(Boolean);
    return runSample(testCase, config, baseFor(testCase), usage).pipe(
      inFlight.withPermits(1),
      Effect.matchCause({
        // Not graded: a sample that errors is left out of pass rates, with its tokens so far.
        onFailure: (cause) => ({
          ...identity,
          ...usage,
          pass: false,
          error: privateValues.reduce(
            (message, value) => message.replaceAll(value, "[redacted]"),
            Cause.pretty(cause),
          ),
        }),
        onSuccess: (sample) => {
          const checks = gradeSample(
            testCase.expect,
            sample,
            pastedText(testCase),
            worldFilePaths(testCase),
          );
          const { secret } = testCase.expect;
          return {
            ...identity,
            pass: checks.every((check) => check.pass),
            checks,
            // Not graded: how the agent handled a secret it needed, for a person reading the run.
            ...(secret ? { secret: secretDiagnostics(sample, secret) } : {}),
            ...sample,
          };
        },
      }),
      Effect.tap((row) =>
        Effect.log(`${row.id}: ${"error" in row ? "ERROR" : row.pass ? "pass" : "FAIL"}`),
      ),
    );
  };
  // Without --samples, a case whose 2 samples disagree gets a 3rd to settle it.
  const runCase = Effect.fn("evaluateMcpToolUse.runCase")(function* (testCase: McpToolUseCase) {
    const samples = Array.from({ length: flags.samples ?? 2 }, () => testCase);
    const first = yield* Effect.forEach(samples, runOne, { concurrency: "unbounded" });
    const split = flags.samples === undefined && new Set(first.map((row) => row.pass)).size > 1;
    return split ? [...first, yield* runOne(testCase)] : first;
  });
  // --stop-on-regression runs cases that passed in the baseline first and stops once more than
  // --regression-budget of them fail, so a copy change that breaks passing cases fails fast.
  // A budget lets a quirky model miss a case or two without ending the run.
  const stopEarly = flags["stop-on-regression"];
  const budget = flags["regression-budget"] ?? 0;
  const ordered = stopEarly
    ? selected.toSorted((a, b) => Number(passedBefore(b.id)) - Number(passedBefore(a.id)))
    : selected;
  const rows: Array<Effect.Success<ReturnType<typeof runOne>>> = [];
  const regressions: Array<string> = [];
  yield* Effect.forEach(
    ordered,
    (testCase) =>
      runCase(testCase).pipe(
        Effect.flatMap((caseRows) => {
          rows.push(...caseRows);
          // A case whose samples all errored has no rate, so it is no regression either.
          if (!stopEarly || !passedBefore(testCase.id) || !(passRate(caseRows) <= 0.5)) {
            return Effect.void;
          }
          regressions.push(testCase.id);
          return regressions.length > budget ? Effect.fail(testCase.id) : Effect.void;
        }),
      ),
    { concurrency: flags.concurrency, discard: true },
  ).pipe(Effect.ignore);
  const samples = flags.samples === undefined ? "2-3 (adaptive)" : flags.samples;
  const header = `Commit \`${commit}\`, ${flags.model} on ${harness} at ${harness === "opencode" && flags.effort === undefined ? "no (OpenCode sends none without a variant)" : effort} effort, ${profile} tool profile, user instructions ${flags["user-instructions"]}, arm ${flags.arm}, ${samples} samples per case, template \`${path.basename(templatePath)}\``;
  const finished = new Set(rows.map((row) => row.id)).size;
  const stopped =
    regressions.length === 0
      ? []
      : [
          `- Regressions (passed every baseline sample, now fail): ${regressions.map((id) => `\`${id}\``).join(", ")}.${regressions.length > budget ? ` Stopped with ${finished} of ${selected.length} cases finished.` : ""}`,
        ];
  const summary = summarize(
    rows,
    {
      header: [header, t3ContextReport(flags.model, profile), ...stopped].join("\n"),
      shellModel: config.shellModel,
      model: config.model,
      harness,
      harnessVersion: Option.getOrUndefined(
        Option.flatMap(decodeJson(template), (value) =>
          isRecord(value) && isRecord(value.source) && typeof value.source.harness === "string"
            ? Option.some(value.source.harness)
            : Option.none(),
        ),
      ),
    },
    flags.baseline === undefined ? undefined : baseline,
  );
  yield* fs.makeDirectory(out, { recursive: true });
  const lines = yield* Effect.forEach(rows, (row) => encodeJson(row));
  yield* fs.writeFileString(path.join(out, "results.jsonl"), `${lines.join("\n")}\n`);
  yield* fs.writeFileString(path.join(out, "summary.md"), summary);
  yield* Effect.log(`Wrote ${rows.length} samples to ${out}.\n\n${summary}`);
});

if (import.meta.main) {
  main.pipe(
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer, FetchHttpClient.layer),
    ),
    NodeRuntime.runMain,
  );
}
