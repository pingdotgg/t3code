import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { mcpServerVariableRecord } from "@t3tools/contracts/agentTools";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { parseElicitationForm } from "@t3tools/provider-acp/server/elicitationForm";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import { t3OrchestrationSystemPrompt } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { CopilotProviderCapabilities } from "./capabilities.ts";
import { copilotImages } from "./images.ts";
import { makeMcpSignIn } from "./mcpSignIn.ts";
import {
  COPILOT_AUTO_MODEL,
  copilotAgent,
  copilotAutoTier,
  copilotContextWindow,
  copilotInference,
  copilotModel,
  decodeCompanyModelSettings,
  withCompanyOptions,
  companyAutoTier,
  type CompanyModelSettings,
} from "./models.ts";
import {
  laneOrdinal,
  makeCopilotProjection,
  makeLane,
  nativeRef,
  type CopilotLane,
  type CopilotSubagent,
} from "./projection.ts";
import {
  copilotAgentMode,
  copilotPermissionMode,
  copilotPermissionResult,
  copilotQuestion,
  copilotQuestionAnswer,
  describeCopilotApproval,
  T3_MCP_SERVER,
  USER_ANSWER,
} from "./requests.ts";
import {
  acceptAssistedApproval,
  COPILOT_PROVIDER,
  copilotCall,
  copilotRetryReason,
  CopilotSdk,
  CopilotSdkError,
  errorText,
  isCopilotSdkError,
  needsExperimentalMode,
  type CopilotElicitation,
  type CopilotElicitationResult,
  type CopilotEvent,
  type CopilotEventOf,
  type CopilotMessageOptions,
  type CopilotModel,
  type CopilotPermissionInvocation,
  type CopilotPermissionResult,
  type CopilotSessionHandle,
  type CopilotSessionOptions,
  type CopilotTask,
  type CopilotTodo,
  type CopilotUserInputRequest,
} from "./sdk.ts";
import { copilotBackgroundShell, copilotTodoSteps, isHiddenTool } from "./toolItems.ts";
import { copilotUsageLimits } from "./usageLimits.ts";
import { copilotUserSettings, type CopilotUserSettings } from "./userSettings.ts";

const OPEN_TIMEOUT = "30 seconds";
const MODELS_TIMEOUT = "10 seconds";
const USAGE_INTERVAL_MS = 60_000;
const INTERRUPT_TIMEOUT_MS = 10_000;
const TEXT_FLUSH_INTERVAL = "50 millis";
// The SDK reports a dead runtime only to requests, so running work needs one to notice.
const LIVENESS_INTERVAL = "4 seconds";
// A stalled open may never end, and must not keep the thread from opening again.
const ABANDONED_OPEN_TIMEOUT = "5 seconds";
// An error usually ends the turn, but Copilot retries some and keeps working.
const ERROR_SETTLE_DELAY = "5 seconds";
const COMPANY_RULES_TIMEOUT = "3 seconds";
const COMMAND_SETTLE_DELAY = "2 seconds";
const STEER_SETTLE_DELAY = "10 seconds";
const MAX_HELD_NOTICES = 10;

const BACKGROUND_WAIT_INSTRUCTIONS =
  'To wait for a background shell you started (tests, a build), call `t3_background_wait` with `taskIds: ["<shellId>"]` before you end your turn. It returns at once, and you are woken when the shell exits. If it ends only after the user acts, such as approving a sign-in link you sent, also pass `needsUserAction: true`. Do not mark work you leave running, or PRs.';

const RESUME_PROMPT = "Continue from where you left off.";

const CONSENT_OPTIONS = [
  { decision: "accept" as const, label: "Approve" },
  { decision: "decline" as const, label: "Decline" },
];

// Copilot ends this with "update the plan based on this feedback and try again".
const PLAN_REVIEW_FEEDBACK =
  "The plan was submitted and the user will review it in T3 Code. It needs no changes now, so do not update or submit it again. Do not start on it. End your turn without calling more tools.";

type RequestItem =
  | Pick<
      Extract<OrchestrationV2TurnItem, { readonly type: "approval_request" }>,
      "type" | "requestKind" | "prompt" | "reason" | "appName" | "options" | "pushHooks"
    >
  | Pick<
      Extract<OrchestrationV2TurnItem, { readonly type: "user_input_request" }>,
      "type" | "questions"
    >
  | { readonly type: "proposed_plan"; readonly markdown: string };

/** Create and resume hold the turn permit while the SDK can wait for a human. */
interface SessionStartup {
  readonly permit: Semaphore.Semaphore;
  readonly answers: Array<Promise<unknown>>;
  active: boolean;
  cancelled: boolean;
}

/** A callback Copilot waits on until the user, or the end of the turn, answers it. */
interface CopilotRequest {
  readonly nativeRequestId: string;
  readonly toolCallId: string | undefined;
  /** The MCP server asking, when Copilot names that instead of the tool call. */
  readonly mcpServer?: string | undefined;
  readonly item: RequestItem;
  /** The edit an approval is about, shown on the tool call it belongs to. */
  readonly diff?: string | undefined;
  /** False when the response lacks what this request needs. */
  readonly answer: (
    response: Omit<ProviderAdapter.ProviderAdapterRuntimeRequestResponseInput, "requestId">,
  ) => boolean;
  readonly cancel: () => void;
}

interface PendingRequest {
  readonly startup: SessionStartup | undefined;
  readonly request: CopilotRequest;
  readonly lane: CopilotLane;
  readonly agent: CopilotSubagent | undefined;
  readonly runtimeRequest: OrchestrationV2RuntimeRequest;
  readonly turnItem: OrchestrationV2TurnItem;
}

/** What Copilot sent for one thread, handled strictly in the order it arrived. */
type ThreadInput =
  | { readonly type: "event"; readonly event: CopilotEvent }
  | { readonly type: "request"; readonly request: CopilotRequest };

type RuntimeInput =
  | {
      readonly type: "thread";
      readonly state: ThreadState;
      readonly session: symbol;
      readonly input: ThreadInput;
    }
  | {
      readonly type: "tasks";
      readonly state: ThreadState;
      readonly session: CopilotSessionHandle;
      readonly revision: number;
      readonly tasks: ReadonlyArray<CopilotTask>;
    }
  | {
      readonly type: "todos";
      readonly state: ThreadState;
      readonly turn: ActiveTurn;
      readonly revision: number;
      readonly todos: ReadonlyArray<CopilotTodo>;
    }
  | {
      readonly type: "compacted";
      readonly state: ThreadState;
      readonly turn: ActiveTurn;
      readonly failure?: OrchestrationV2ProviderFailure;
    }
  | { readonly type: "lost"; readonly cause: unknown };

type SentMessage = "prompt" | ProviderAdapter.ProviderAdapterTurnMessage["messageId"];

interface ActiveTurn {
  readonly input: ProviderAdapter.ProviderAdapterTurnInput;
  /** The id Copilot echoes on this turn's prompt, or the event that woke the agent. */
  nativeTurnId: string;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly lane: CopilotLane & {
    readonly runId: ProviderAdapter.ProviderAdapterTurnInput["runId"];
  };
  readonly startedAt: DateTime.Utc;
  readonly completed: Deferred.Deferred<void>;
  /** Done once Copilot reads the prompt; earlier output belongs to work it had already begun. */
  prompted: boolean;
  readonly compacting: boolean;
  readonly unreadSteers: Set<ProviderAdapter.ProviderAdapterTurnMessage["messageId"]>;
  /** Copilot's own id for each message sent, the only one it gives for a message it refuses. */
  readonly sent: Map<string, SentMessage>;
  readonly models: Set<string>;
  readonly taskCalls: Map<string, CopilotEventOf<"tool.execution_start">["data"]>;
  usage:
    | {
        readonly inputTokens: number;
        readonly outputTokens: number;
        readonly cacheReadTokens: number;
        readonly cacheWriteTokens: number;
        readonly reasoningTokens: number;
      }
    | undefined;
  todoRevision: number;
  todoPlanId: Extract<OrchestrationV2TurnItem, { readonly type: "todo_list" }>["planId"] | null;
  compaction: { readonly id: string; readonly startedAt: DateTime.Utc } | undefined;
  hasSubagents: boolean;
  failure: OrchestrationV2ProviderFailure | undefined;
  rateLimited: boolean;
  /** A request Copilot is sending again, until the model answers. */
  retry: ModelRetry | undefined;
  interrupted: boolean;
  preserveBackgroundAgents: boolean;
}

interface ModelRetry {
  readonly startedAt: DateTime.Utc;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly retry: OrchestrationV2ProviderRetry;
}

/** Work Copilot began by itself, held until T3 starts the run that shows it. */
interface CopilotWake {
  readonly held: Array<ThreadInput>;
  offered: boolean;
}

interface BackgroundShell {
  readonly command: string;
  readonly description: string;
  awaited: boolean;
  needsUserAction: boolean;
}

interface ThreadState {
  readonly nativeId: string;
  providerThread: OrchestrationV2ProviderThread;
  appThreadId: ThreadId;
  /** False until Copilot has the session, which it gets with the first turn. */
  created: boolean;
  /** Copilot discards an unnamed session until its first prompt or explicit save. */
  needsSave: boolean;
  session: CopilotSessionHandle | null;
  sessionKey: symbol;
  configKey: string;
  rules: CopilotUserSettings["rules"];
  companyModel: CompanyModelSettings | undefined;
  /** The session's Auto tier is the user's choice, which Copilot keeps until told otherwise. */
  choseTier: boolean;
  /** Done once the session has read what the company allows. */
  companyRules: Deferred.Deferred<void>;
  applied: {
    model: string;
    permissionMode: string;
    agentMode: string;
    /** Null until known: a resumed session keeps the agent it last ran as. */
    agent: string | undefined | null;
  };
  policy: ProviderAdapter.ProviderAdapterRuntimePolicy;
  turn: ActiveTurn | null;
  wake: CopilotWake | null;
  /** Work T3 gave up on is still winding down; its output belongs to no run. */
  discarding: "reply" | "reply-and-idle" | null;
  readonly droppedSteers: Set<string>;
  readonly agents: Map<string, CopilotSubagent>;
  /** Copilot can give a finished agent more work under the same id. */
  readonly finishedAgents: Map<string, CopilotSubagent>;
  /** The turn each agent reports under, which for a background agent may be over. */
  readonly agentTurns: Map<string, ActiveTurn>;
  /** Problems reported while no turn ran, such as a session start hook that failed. */
  readonly notices: Array<SideProblem>;
  taskRevision: number;
  readonly shells: Map<string, BackgroundShell>;
  /** Keeps its report time, so a turn that republishes it does not pass it off as new. */
  context:
    | { readonly usedTokens: number; readonly maxTokens: number; readonly updatedAt: string }
    | undefined;
}

const protocolError = (
  detail: string,
  extra: {
    readonly reason?: ProviderAdapter.ProviderAdapterFailureReason;
    readonly cause?: unknown;
  } = {},
) =>
  new ProviderAdapter.ProviderAdapterProtocolError({ driver: COPILOT_PROVIDER, detail, ...extra });

const COPILOT_REQUEST_ERROR_CLASS: Partial<
  Record<string, OrchestrationV2ProviderFailure["class"]>
> = {
  quota: "usage_limit",
  authentication: "permission_error",
  authorization: "permission_error",
  policy: "permission_error",
};

const REMEDIATION: Partial<
  Record<NonNullable<CopilotEventOf<"session.warning">["data"]["remediation"]>, string>
> = {
  sign_in: "Sign in from Settings > Providers.",
  switch_account: "Sign in with another account from Settings > Providers.",
  rewind_conversation: "Rewind the conversation to continue.",
};

/** Copilot leaves the page to open and the step to take out of the message itself. */
const withGuidance = ({
  message,
  url,
  remediation,
}: Pick<CopilotEventOf<"session.warning">["data"], "message" | "url" | "remediation">) =>
  [
    message,
    remediation === undefined ? undefined : REMEDIATION[remediation],
    url === undefined || message.includes(url) ? undefined : url,
  ]
    .filter((line) => line !== undefined)
    .join("\n");

interface SideProblem {
  readonly id: string;
  readonly message: string;
}

/** What went wrong without ending the turn, or undefined for an event that reports no problem. */
function sideProblem(
  event: CopilotEvent,
): { readonly id: string; readonly message: string } | undefined {
  switch (event.type) {
    case "session.warning":
      return { id: event.id, message: withGuidance(event.data) };
    case "session.error": {
      const { errorType } = event.data;
      return errorType === "hook" || (errorType === "persistence" && event.ephemeral === true)
        ? { id: event.id, message: withGuidance(event.data) }
        : undefined;
    }
    case "hook.end": {
      const { success, hookType, error } = event.data;
      if (success) return undefined;
      const source = error?.source?.trim();
      return {
        // A hook can fail on every tool call, which one notice covers.
        id: `hook:${hookType}:${source ?? ""}`,
        message: [
          `A GitHub Copilot ${hookType} hook${source ? ` from ${source}` : ""} failed.`,
          error?.message.trim(),
        ]
          .filter(Boolean)
          .join("\n"),
      };
    }
    default:
      return undefined;
  }
}

/** Why the model stopped short of a whole reply; Copilot still ends the turn normally. */
const CUT_OFF: Partial<Record<string, string>> = {
  length: "This reply was cut off because it reached the model's output limit.",
  content_filter: "GitHub Copilot's content filter stopped this reply.",
};

const MODEL_CHANGE_REASONS: Partial<Record<string, string>> = {
  rate_limit_auto_switch: "the chosen model is rate limited",
  refusal_fallback: "the chosen model declined this request",
};

const SESSION_OPEN_ELSEWHERE =
  "This conversation is open in another GitHub Copilot client, such as the Copilot CLI. Close it there, then send your message again.";

/** Company policy can forbid the sandbox settings a user chose for themselves. */
const refusesSandbox = ({ cause }: CopilotSdkError) =>
  /sandbox configuration update violates managed policy|managed_sandbox_policy_conflict/iu.test(
    `${errorText(cause)} ${JSON.stringify(typeof cause === "object" && cause !== null && "data" in cause ? cause.data : "")}`,
  );

const MISSING_AUTH = "Session was not created with authentication info or custom provider";

function turnFailure(
  data: CopilotEventOf<"session.error">["data"],
  now: DateTime.Utc,
): OrchestrationV2ProviderFailure {
  // Copilot reports a missing login as a generic model resolution error on the first prompt.
  if (
    data.errorCode === "no_account" ||
    (data.errorType === "query" && data.message.includes(MISSING_AUTH))
  ) {
    return makeProviderFailure({
      class: "permission_error",
      code: "not_signed_in",
      message: new CopilotSdkError({ operation: "session.send", reason: "not_signed_in" }).message,
    });
  }
  return makeProviderFailure({
    message: withGuidance(data),
    code: data.errorCode ?? data.errorType,
    class:
      // Copilot names the allowance that ran out; a bare rate limit is a busy moment that passes.
      data.errorType === "rate_limit" && data.errorCode?.startsWith("user_") === true
        ? "usage_limit"
        : (COPILOT_REQUEST_ERROR_CLASS[data.errorType] ?? "provider_error"),
    resetAt:
      data.retryAfterSeconds === undefined
        ? null
        : DateTime.formatIso(DateTime.add(now, { seconds: data.retryAfterSeconds })),
  });
}

const callFailure = (cause: unknown) =>
  makeProviderFailure({
    cause,
    message: isCopilotSdkError(cause)
      ? cause.reason === "request_failed"
        ? errorText(cause.cause) || cause.message
        : cause.message
      : undefined,
    class: "provider_error",
  });

type McpServers = NonNullable<NonNullable<CopilotSessionOptions["mcp"]>["servers"]>;

function mcpServers(session: McpProviderSession.McpProviderSessionConfig): McpServers {
  return Object.fromEntries([
    ...(session.tools?.servers ?? []).map((server): [string, McpServers[string]] => [
      server.name,
      server.transport.type === "stdio"
        ? {
            type: "stdio",
            command: server.transport.command,
            args: [...server.transport.args],
            env: mcpServerVariableRecord(server.transport.env),
            tools: ["*"],
          }
        : {
            type: "http",
            url: server.transport.url,
            headers: mcpServerVariableRecord(server.transport.headers),
            tools: ["*"],
          },
    ]),
    [
      T3_MCP_SERVER,
      {
        type: "http",
        url: session.endpoint,
        headers: { Authorization: session.authorizationHeader },
        tools: ["*"],
      },
    ],
  ]);
}

interface SessionConfig {
  readonly cwd: string;
  readonly trusted: boolean;
  readonly systemMessage: string;
  readonly mcp: McpProviderSession.McpProviderSessionConfig | undefined;
  readonly extraRoots: ReadonlyArray<string>;
  readonly user: CopilotUserSettings;
}

const disabledServers = (mcp: SessionConfig["mcp"]) => mcp?.tools?.disabledAgentMcpServers ?? [];

/** Everything Copilot reads only while loading a session. */
const sessionConfigKey = ({ cwd, trusted, extraRoots, systemMessage, mcp, user }: SessionConfig) =>
  JSON.stringify([
    cwd,
    trusted,
    extraRoots,
    systemMessage,
    user,
    mcp?.endpoint,
    mcp?.authorizationHeader,
    mcp?.tools?.fingerprint,
    mcp?.tools?.servers,
    mcp?.tools?.disabledAgentMcpServers,
  ]);

const modelKey = (selection: ModelSelection, inference: CopilotSessionOptions["inference"]) =>
  JSON.stringify([copilotModel(selection), inference, copilotAutoTier(selection)]);

/** What follows `/compact`, or undefined for any other message. */
function compactInstructions(message: ProviderAdapter.ProviderAdapterTurnMessage) {
  // With files it is an ordinary prompt, as it is for the server.
  if (message.attachments.length > 0) return undefined;
  const match = /^\s*\/compact(?:\s+([\s\S]*))?$/iu.exec(message.text);
  return match === null ? undefined : (match[1]?.trim() ?? "");
}

/** Copilot also accepts a name in another case, and a plugin's skill without the plugin. */
function knownCommand(known: ReadonlyArray<string>, name: string): string | undefined {
  if (known.includes(name)) return name;
  const wanted = name.toLowerCase();
  const matches = known.filter((candidate) => {
    const lower = candidate.toLowerCase();
    return lower === wanted || lower.endsWith(`:${wanted}`);
  });
  return matches.length === 1 ? matches[0] : undefined;
}

const SUPPRESS_INIT = /^\s*\/init\s+suppress\s*$/iu;

const initSuppressCall = <A>(
  operation: "sessions.save" | "commands.invoke",
  call: () => Promise<A>,
) =>
  copilotCall(operation, call).pipe(
    Effect.timeout(OPEN_TIMEOUT),
    Effect.mapError((cause) => {
      // The CLI is already running. ENOENT here can refer to a session or settings file.
      if (
        cause._tag === "CopilotSdkError" &&
        cause.reason !== "request_failed" &&
        cause.reason !== "not_installed"
      ) {
        return cause;
      }
      return new CopilotSdkError({
        operation,
        reason: operation === "sessions.save" ? "init_suppress_save" : "init_suppress_unconfirmed",
        cause,
      });
    }),
  );

/**
 * A skill or one of Copilot's commands is a prompt only its runtime can write out, so it is asked to.
 * T3 composers insert `$name`; `/name` is Copilot's own form and counts only at the start.
 */
const expandCommands = Effect.fnUntraced(function* (
  session: CopilotSessionHandle,
  text: string,
  inlineContextLength = 0,
) {
  const command = /^\s*\/(\S+)(?:\s+([\s\S]*))?$/u.exec(text);
  // Mentions in inline handoff history are history, not this turn's skill.
  const mentioned = new Set(
    Array.from(
      text.slice(inlineContextLength).matchAll(SKILL_MENTION_PATTERN),
      (match) => match[2] ?? "",
    ),
  );
  if (command === null && mentioned.size === 0) return text;
  const known = yield* copilotCall("commands.list", () => session.commandNames()).pipe(
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );
  const commandPrompt = (name: string, input: string) =>
    copilotCall("commands.invoke", () => session.commandPrompt(name, input));
  const invoked = knownCommand(known, command?.[1] ?? "");
  if (invoked !== undefined) {
    return yield* commandPrompt(invoked, command?.[2] ?? "").pipe(
      Effect.mapError((cause) =>
        protocolError(
          errorText(cause.cause).replace(
            /^Request session\.commands\.invoke failed with message: /u,
            "",
          ) || cause.message,
          { cause },
        ),
      ),
    );
  }
  const prompts = yield* Effect.forEach(
    new Set([...mentioned].flatMap((name) => knownCommand(known, name) ?? [])),
    (name) => commandPrompt(name, "").pipe(Effect.orElseSucceed(() => undefined)),
  );
  return [text, ...prompts.filter((prompt) => prompt !== undefined)].join("\n\n");
});

// Continuations and manual compactions have a stored event instead of a user prompt.
const EVENT_TURN_PREFIX = "wake:";

/** Root events that mean the agent is working, seen while no T3 run is. */
const WORK_EVENTS: ReadonlySet<CopilotEvent["type"]> = new Set([
  "assistant.turn_start",
  "assistant.message",
  "assistant.message_delta",
  "assistant.reasoning_delta",
  "tool.execution_start",
]);

const SETTLED_REQUEST_EVENTS: ReadonlySet<CopilotEvent["type"]> = new Set([
  "permission.completed",
  "user_input.completed",
  "elicitation.completed",
]);

const MODEL_OUTPUT_EVENTS: ReadonlySet<CopilotEvent["type"]> = new Set(
  [...WORK_EVENTS].filter((type) => type !== "assistant.turn_start"),
);

export interface CopilotAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  /** The last catalog Copilot listed, which holds each model's context sizes. */
  readonly getModels?: () => ReadonlyArray<CopilotModel>;
  readonly onUsageLimits?: ManagedServerProvider["applyUsageLimits"];
}

/**
 * Copilot signs in, and bills, with any `GH_TOKEN` it is given. The login chosen for a repository
 * must not replace the account Copilot itself uses, so only an instance with its own token gets it.
 */
function workspaceEnvironment(
  policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
  instance: NodeJS.ProcessEnv,
): Record<string, string> {
  const { GH_TOKEN, ...rest } = ProviderAdapter.runtimePolicyEnvironment(policy);
  return GH_TOKEN !== undefined && instance.COPILOT_GITHUB_TOKEN ? { ...rest, GH_TOKEN } : rest;
}

export const makeCopilotAdapter = Effect.fn("makeCopilotAdapter")(function* (
  options: CopilotAdapterOptions,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const host = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const sdk = yield* CopilotSdk;
  const agentScope = yield* AgentScope;
  yield* mcpSessions.showsApprovalRequests(options.instanceId);

  const openSession = Effect.fn("CopilotAdapter.openSession")(
    function* (input: ProviderAdapter.ProviderAdapterOpenSessionInput) {
      const scope = yield* Effect.scope;
      const runPromise = Effect.runPromiseWith(yield* Effect.context());
      const createdAt = yield* DateTime.now;
      const cwd = input.runtimePolicy.cwd ?? process.cwd();
      const environment: NodeJS.ProcessEnv = {
        ...McpProviderSession.withAgentDeviceEnvironment(
          options.environment,
          yield* mcpSessions.read(input.threadId),
        ),
        ...workspaceEnvironment(input.runtimePolicy, options.environment),
        // PortScanner.AGENT_THREAD_ENV, as a literal because this package cannot reach apps/server.
        T3CODE_THREAD_ID: input.threadId,
      };
      const client = yield* sdk
        .open({ binaryPath: options.binaryPath, environment, cwd, threadId: input.threadId })
        .pipe(
          Effect.provideService(AgentScope, agentScope),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.timeout(OPEN_TIMEOUT),
        );
      const { trackAgent } = host;
      if (trackAgent !== undefined) {
        yield* Effect.acquireRelease(Effect.sync(trackAgent), (release) => Effect.sync(release));
      }

      let providerSession: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver: COPILOT_PROVIDER,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd,
        model: input.modelSelection.model,
        capabilities: CopilotProviderCapabilities,
        createdAt,
        updatedAt: createdAt,
        lastError: null,
      };
      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterEvent,
        ProviderAdapter.ProviderAdapterError
      >();
      const emit = (event: ProviderAdapter.ProviderAdapterEvent) =>
        Queue.offer(events, event).pipe(Effect.asVoid);
      const projection = makeCopilotProjection({ idAllocator, emit });
      const threads = new Map<string, ThreadState>();
      // A stopped open can outlive unloadThread. The SDK detaches by id, even on retry.
      const abandoned = new Map<string, Promise<boolean>>();
      const pendingRequests = new Map<string, PendingRequest>();
      const inputs = yield* Queue.unbounded<RuntimeInput>();
      // Held while an input is handled or a turn changes, so their events never interleave.
      const permit = yield* Semaphore.make(1);
      let lost = false;

      const hasRunningAgents = (state: ThreadState) => state.agents.size > 0;
      const isBusy = (state: ThreadState) =>
        state.turn !== null ||
        state.wake !== null ||
        state.shells.size > 0 ||
        hasRunningAgents(state);

      const reportStartupPhase = Effect.fnUntraced(function* (phase: string | undefined) {
        const { startupPhase: _previous, ...current } = providerSession;
        providerSession = {
          ...current,
          ...(phase === undefined ? {} : { startupPhase: phase }),
          updatedAt: yield* DateTime.now,
        };
        yield* emit({
          type: "provider_session.updated",
          driver: COPILOT_PROVIDER,
          providerSession,
        });
      });

      const pendingItem = (shell: string) => {
        const nativeItemId = projection.backgroundCommandItem(shell);
        return nativeItemId === undefined ? {} : { nativeItemId };
      };

      const publishThread = Effect.fnUntraced(function* (state: ThreadState) {
        state.providerThread = {
          ...state.providerThread,
          pendingBackgroundTasks: [...state.shells].map(([taskId, shell]) => ({
            taskId,
            ...pendingItem(taskId),
            kind: "command" as const,
            command: shell.command,
            ...(shell.description.trim().length === 0 ? {} : { description: shell.description }),
            ...(shell.awaited ? { awaited: true as const } : {}),
            ...(shell.needsUserAction ? { needsUserAction: true as const } : {}),
          })),
          updatedAt: yield* DateTime.now,
        };
        yield* emit({
          type: "provider_thread.updated",
          driver: COPILOT_PROVIDER,
          providerThread: state.providerThread,
          ...(state.turn === null ? { sessionScoped: true } : {}),
        });
      });

      const publishTurn = Effect.fnUntraced(function* (
        state: ThreadState,
        turn: ActiveTurn,
        status: OrchestrationV2ProviderTurn["status"],
      ) {
        const now = yield* DateTime.now;
        const { usage } = turn;
        const settled = status !== "running";
        yield* emit({
          type: "provider_turn.updated",
          driver: COPILOT_PROVIDER,
          ...(settled ? retainedRequests(turn) : {}),
          providerTurn: {
            id: turn.providerTurnId,
            providerThreadId: state.providerThread.id,
            nodeId: turn.input.rootNodeId,
            runAttemptId: turn.input.attemptId,
            nativeTurnRef: nativeRef(turn.nativeTurnId),
            ordinal: turn.input.providerTurnOrdinal,
            status,
            startedAt: turn.startedAt,
            completedAt: settled ? now : null,
            ...(state.context === undefined ? {} : { tokenUsage: state.context }),
            ...(!settled || usage === undefined
              ? {}
              : {
                  turnTokenUsage: {
                    usageScope: "main_agent" as const,
                    usageStatus:
                      status === "completed" ? ("complete" as const) : ("partial" as const),
                    // Copilot's inputTokens already include cache reads and writes.
                    inputTokens: usage.inputTokens,
                    cachedInputTokens: usage.cacheReadTokens,
                    cacheCreationTokens: usage.cacheWriteTokens,
                    outputTokens: usage.outputTokens,
                    reasoningTokens: usage.reasoningTokens,
                    hasSubagents: turn.hasSubagents,
                    ...(turn.models.size === 0 ? {} : { models: [...turn.models] }),
                  },
                }),
          },
        });
      });

      const emitRetry = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        { startedAt, failure, retry }: ModelRetry,
        status: "running" | "completed" | "interrupted",
      ) {
        yield* projection.emitItem(
          makeProviderRetryTurnItem({
            driver: COPILOT_PROVIDER,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId: turn.input.rootNodeId,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurnId,
            itemOrdinal: laneOrdinal(turn.lane, "terminal-failure"),
            failure,
            retry,
            status,
            startedAt,
            updatedAt: yield* DateTime.now,
          }),
        );
      });

      const resolveRequest = Effect.fnUntraced(function* (
        pending: PendingRequest,
        status: "resolved" | "cancelled",
      ) {
        const { lane, runtimeRequest, turnItem } = pending;
        pendingRequests.delete(runtimeRequest.id);
        const now = yield* DateTime.now;
        yield* emit({
          type: "runtime_request.updated",
          driver: COPILOT_PROVIDER,
          threadId: lane.threadId,
          runtimeRequest: { ...runtimeRequest, status, resolvedAt: now },
        });
        const settled = status === "resolved" ? ("completed" as const) : ("cancelled" as const);
        yield* projection.emitNode(lane, {
          id: runtimeRequest.nodeId,
          nativeItemId: pending.request.nativeRequestId,
          kind: turnItem.type === "user_input_request" ? "user_input_request" : "approval_request",
          status: settled,
          startedAt: runtimeRequest.createdAt,
          completedAt: now,
          runtimeRequestId: runtimeRequest.id,
        });
        yield* projection.emitItem({
          ...turnItem,
          status: settled,
          completedAt: now,
          updatedAt: now,
        });
      });

      const cancelRequests = Effect.fnUntraced(function* (
        owns: (pending: PendingRequest) => boolean,
      ) {
        for (const pending of pendingRequests.values()) {
          if (!owns(pending)) continue;
          pending.request.cancel();
          yield* resolveRequest(pending, "cancelled");
        }
      });

      /** A background agent's question outlives the turn that started the agent. */
      const cancelTurnRequests = (turn: ActiveTurn) =>
        cancelRequests(({ lane, agent }) => lane === turn.lane && agent?.background !== true);

      const retainedRequests = (turn: ActiveTurn) => {
        const ids = [...pendingRequests.values()].flatMap(({ lane, runtimeRequest }) =>
          lane === turn.lane ? [runtimeRequest.id] : [],
        );
        return ids.length === 0 ? {} : { retainedRuntimeRequestIds: ids };
      };

      const stopTask = Effect.fn("CopilotAdapter.stopTask")(function* (
        state: ThreadState,
        taskId: string,
      ) {
        const { session } = state;
        const detail = "GitHub Copilot did not confirm stopping the task.";
        if (session === null) return yield* protocolError(detail);
        const cancelled = yield* copilotCall("tasks.cancel", () => session.cancelTask(taskId)).pipe(
          Effect.timeout(INTERRUPT_TIMEOUT_MS),
          Effect.mapError((cause) => protocolError(detail, { cause })),
        );
        if (!cancelled) return yield* protocolError(detail);
      });

      const cancelTasks = (state: ThreadState, ids: ReadonlyArray<string>) => {
        const { session } = state;
        return session === null
          ? Effect.void
          : Effect.forEach(
              ids,
              (id) =>
                copilotCall("tasks.cancel", () => session.cancelTask(id)).pipe(
                  Effect.ignore({ log: true }),
                ),
              { concurrency: "unbounded", discard: true },
            ).pipe(Effect.forkIn(scope), Effect.asVoid);
      };

      const finishAgent = Effect.fnUntraced(function* (
        state: ThreadState,
        agent: CopilotSubagent,
        status: "completed" | "cancelled" | "interrupted" | "failed",
        failure?: string,
      ) {
        state.agents.delete(agent.agentId);
        state.finishedAgents.set(agent.agentId, agent);
        yield* cancelRequests((pending) => pending.agent === agent);
        yield* projection.settleSubagent(agent, status, failure);
      });

      const settleAgents = Effect.fnUntraced(function* (
        state: ThreadState,
        status: "interrupted" | "failed",
        lane?: CopilotLane,
        preserveBackground = false,
      ) {
        const stopped: Array<string> = [];
        for (const agent of state.agents.values()) {
          if (lane !== undefined && agent.parent !== lane) continue;
          if (preserveBackground && agent.background) continue;
          stopped.push(agent.agentId);
          yield* finishAgent(state, agent, status);
        }
        yield* cancelTasks(state, stopped);
      });

      let usageReadAt = 0;
      /** A turn spends the allowance, which T3 otherwise reads only every few minutes. */
      const refreshUsageLimits = Effect.gen(function* () {
        const { onUsageLimits } = options;
        const now = yield* DateTime.now;
        const at = DateTime.toEpochMillis(now);
        if (onUsageLimits === undefined || lost || at - usageReadAt < USAGE_INTERVAL_MS) return;
        usageReadAt = at;
        yield* copilotCall("account.getQuota", () =>
          Promise.all([client.quota(), client.account()]),
        ).pipe(
          Effect.flatMap(([quota, { quotaReset }]) => {
            const limits = copilotUsageLimits(quota, DateTime.formatIso(now), quotaReset);
            return limits === undefined
              ? Effect.void
              : onUsageLimits({
                  checkedAt: limits.checkedAt,
                  windows: limits.windows,
                  complete: true,
                });
          }),
          Effect.ignore({ log: true }),
          Effect.forkIn(scope),
        );
      });

      // Callers hold the permit.
      const finalizeTurn = Effect.fnUntraced(function* (
        state: ThreadState,
        turn: ActiveTurn,
        status: "completed" | "interrupted" | "failed",
        failure?: OrchestrationV2ProviderFailure,
      ) {
        if (state.turn !== turn) return;
        yield* cancelTurnRequests(turn);
        // Background agents outlive a failed answer, but not the Copilot process.
        const keepsAgents = !lost && (turn.preserveBackgroundAgents || status === "failed");
        if (status !== "completed") {
          yield* settleAgents(state, "interrupted", turn.lane, keepsAgents);
        }
        yield* projection.settleLane(turn.lane, status);
        if (turn.compaction !== undefined) {
          yield* projection.emitCompaction(
            turn.lane,
            turn.compaction,
            status === "completed" ? "interrupted" : status,
          );
        }
        if (turn.retry !== undefined && status !== "failed") {
          yield* emitRetry(turn, turn.retry, status);
        }
        for (const messageId of turn.unreadSteers) {
          state.droppedSteers.add(messageId);
          yield* emit({
            type: "steer.updated",
            driver: COPILOT_PROVIDER,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            messageId,
            status: "cancelled",
          });
        }
        yield* publishTurn(state, turn, status);
        state.providerThread = {
          ...state.providerThread,
          status: "active",
          firstRunOrdinal: state.providerThread.firstRunOrdinal ?? turn.input.runOrdinal,
          lastRunOrdinal: turn.input.runOrdinal,
        };
        yield* publishThread(state);
        const terminal = {
          type: "turn.terminal" as const,
          driver: COPILOT_PROVIDER,
          providerThreadId: state.providerThread.id,
          providerTurnId: turn.providerTurnId,
          runOrdinal: turn.input.runOrdinal,
          threadDisposition: "reusable" as const,
          ...retainedRequests(turn),
          ...(keepsAgents && [...state.agents.values()].some((agent) => agent.parent === turn.lane)
            ? { childTurnsContinue: true as const }
            : {}),
        };
        yield* emit(
          status === "failed"
            ? {
                ...terminal,
                status,
                failure: failure ?? makeProviderFailure({ class: "provider_error" }),
                failureItemOrdinal: laneOrdinal(turn.lane, "terminal-failure"),
                ...(turn.rateLimited ? { rateLimited: true } : {}),
                ...(turn.retry === undefined
                  ? {}
                  : { retry: turn.retry.retry, retryStartedAt: turn.retry.startedAt }),
              }
            : {
                ...terminal,
                status,
                failure: null,
              },
        );
        state.turn = null;
        yield* Deferred.succeed(turn.completed, undefined);
        yield* refreshUsageLimits;
      });

      const settleTurn = (state: ThreadState, turn: ActiveTurn) =>
        finalizeTurn(
          state,
          turn,
          turn.interrupted ? "interrupted" : turn.failure === undefined ? "completed" : "failed",
          turn.failure,
        );

      /** Settles a turn Copilot should have ended by itself, unless something changed meanwhile. */
      const settleTurnAfter = (
        state: ThreadState,
        turn: ActiveTurn,
        delay: typeof ERROR_SETTLE_DELAY | typeof STEER_SETTLE_DELAY,
        stillDue: () => boolean,
      ) =>
        permit
          .withPermit(
            Effect.suspend(() =>
              state.turn === turn && stillDue() ? settleTurn(state, turn) : Effect.void,
            ),
          )
          .pipe(Effect.delay(delay), Effect.forkIn(scope), Effect.asVoid);

      const openRequest = Effect.fnUntraced(function* (
        state: ThreadState,
        request: CopilotRequest,
        {
          lane: turnLane,
          agent,
          startup,
        }: Partial<Pick<PendingRequest, "lane" | "agent" | "startup">>,
      ) {
        const { item } = request;
        if (item.type === "proposed_plan") {
          if (!turnLane) return request.cancel();
          const planId = yield* idAllocator.allocate.plan({
            threadId: turnLane.threadId,
            ...(turnLane.runId === null ? {} : { runId: turnLane.runId }),
            driver: COPILOT_PROVIDER,
          });
          yield* projection.emitPlan(
            turnLane,
            request.nativeRequestId,
            state.turn?.startedAt ?? (yield* DateTime.now),
            { kind: "proposed_plan", markdown: item.markdown },
            planId,
          );
          request.answer({});
          return;
        }
        const now = yield* DateTime.now;
        const requestId = yield* idAllocator.allocate.runtimeRequest({
          driver: COPILOT_PROVIDER,
          ...(turnLane?.providerTurnId == null ? {} : { providerTurnId: turnLane.providerTurnId }),
          nativeRequestId: request.nativeRequestId,
        });
        const nodeId = idAllocator.derive.approvalNode({ requestId });
        const lane =
          turnLane ??
          makeLane({
            key: request.nativeRequestId,
            threadId: state.appThreadId,
            runId: null,
            rootNodeId: nodeId,
            providerThreadId: state.providerThread.id,
            providerTurnId: null,
            ordinalBase: 0,
          });
        const questions = item.type === "user_input_request";
        const runtimeRequest: OrchestrationV2RuntimeRequest = {
          id: requestId,
          nodeId,
          providerTurnId: lane.providerTurnId,
          nativeRequestRef: nativeRef(request.nativeRequestId),
          kind: item.type === "user_input_request" ? "user_input" : item.requestKind,
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: input.providerSessionId,
            ...(questions ? {} : { supportsFeedback: true }),
          },
          createdAt: now,
          resolvedAt: null,
        };
        const turnItem: OrchestrationV2TurnItem = {
          id: idAllocator.derive.approvalTurnItem({ requestId }),
          threadId: lane.threadId,
          runId: lane.runId,
          nodeId,
          providerThreadId: lane.providerThreadId,
          providerTurnId: lane.providerTurnId,
          nativeItemRef: nativeRef(request.nativeRequestId),
          parentItemId: null,
          ordinal: turnLane ? laneOrdinal(lane, `request:${request.nativeRequestId}`) : 0,
          status: "waiting",
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          requestId,
          ...item,
        };
        pendingRequests.set(requestId, { request, lane, agent, runtimeRequest, turnItem, startup });
        yield* projection.emitNode(lane, {
          id: nodeId,
          nativeItemId: request.nativeRequestId,
          kind: item.type,
          status: "waiting",
          startedAt: now,
          completedAt: null,
          runtimeRequestId: requestId,
        });
        yield* projection.emitItem(turnItem);
        // A response can commit as soon as the actionable request is published.
        yield* emit({
          type: "runtime_request.updated",
          driver: COPILOT_PROVIDER,
          threadId: lane.threadId,
          runtimeRequest,
        });
      });

      const readTasks = (state: ThreadState) => {
        const { session } = state;
        const revision = ++state.taskRevision;
        return session === null
          ? Effect.void
          : copilotCall("tasks.list", () => session.tasks()).pipe(
              Effect.flatMap((tasks) =>
                Queue.offer(inputs, { type: "tasks", state, session, revision, tasks }),
              ),
              Effect.ignore({ log: true }),
              Effect.forkIn(scope),
              Effect.asVoid,
            );
      };

      const readTodos = (state: ThreadState, turn: ActiveTurn) => {
        const { session } = state;
        const revision = ++turn.todoRevision;
        return session === null
          ? Effect.void
          : copilotCall("plan.readSqlTodos", () => session.todos()).pipe(
              Effect.flatMap((todos) =>
                Queue.offer(inputs, { type: "todos", state, turn, revision, todos }),
              ),
              Effect.ignore({ log: true }),
              Effect.forkIn(scope),
              Effect.asVoid,
            );
      };

      const appendText = Effect.fnUntraced(function* (
        lane: CopilotLane,
        kind: "assistant" | "reasoning",
        id: string,
        chunk: string,
      ) {
        const flush = yield* projection.appendText(lane, kind, id, chunk);
        if (flush === undefined) return;
        yield* permit
          .withPermit(flush)
          .pipe(Effect.delay(TEXT_FLUSH_INTERVAL), Effect.forkIn(scope));
      });

      /** Output every agent produces the same way, the root one and its subagents. */
      const handleOutput = Effect.fnUntraced(function* (lane: CopilotLane, event: CopilotEvent) {
        // Fusion can still discard a draft; the one it picks arrives whole. Its tools ran either way.
        if (
          event.ephemeral === true &&
          "fusion" in event.data &&
          event.data.fusion !== undefined &&
          event.data.fusion.commitId == null &&
          !event.type.startsWith("tool.")
        ) {
          return;
        }
        switch (event.type) {
          case "assistant.message_delta":
            return yield* appendText(
              lane,
              "assistant",
              event.data.messageId,
              event.data.deltaContent,
            );
          case "assistant.reasoning_delta":
            return yield* appendText(
              lane,
              "reasoning",
              event.data.reasoningId,
              event.data.deltaContent,
            );
          case "assistant.message":
            return yield* projection.completeText(
              lane,
              "assistant",
              event.data.messageId,
              event.data.content,
            );
          case "assistant.reasoning":
            return yield* projection.completeText(
              lane,
              "reasoning",
              event.data.reasoningId,
              event.data.content,
            );
          case "tool.execution_start":
            return isHiddenTool(event.data)
              ? undefined
              : yield* projection.startTool(lane, event.data);
          case "tool.shell_output":
            return yield* projection.appendToolOutput(lane, event.data.toolCallId, event.data.text);
          case "tool.execution_complete":
            return yield* projection.completeTool(lane, event.data);
          default:
            return;
        }
      });

      const interruptCommands = (state: ThreadState) =>
        Effect.forEach(
          [...state.shells.keys()],
          (shell) => projection.settleBackgroundCommand(shell, { interrupted: true }),
          { discard: true },
        );

      /** Keeps a command's item live after the turn, or the agent, that started it. */
      const followBackgroundCommand = Effect.fnUntraced(function* (
        state: ThreadState,
        event: CopilotEvent,
      ) {
        if (event.type === "system.notification") {
          const { kind } = event.data;
          if (kind.type === "shell_completed") {
            yield* projection.settleBackgroundCommand(kind.shellId, { exitCode: kind.exitCode });
          } else if (kind.type === "shell_detached_completed") {
            yield* projection.settleBackgroundCommand(kind.shellId, {});
          }
        } else if (event.type === "tool.shell_output") {
          const { toolCallId, text } = event.data;
          const running =
            event.agentId === undefined ? state.turn !== null : state.agents.has(event.agentId);
          if (!running) yield* projection.appendBackgroundOutput(toolCallId, text);
        } else if (event.type === "tool.execution_complete") {
          const shell = copilotBackgroundShell(event.data);
          if (shell === undefined) return;
          // The task list came first and lacks the item, or the command has already ended.
          if (state.shells.has(shell)) yield* publishThread(state);
          else yield* readTasks(state);
        }
      });

      /** A shell's own end event names its exit code but can arrive after the task list. */
      const settleEndedCommands = (
        tasks: ReadonlyArray<CopilotTask>,
        known: ReadonlyMap<string, unknown>,
      ) => {
        const running = new Set(
          tasks.flatMap(({ id, status }) => (status === "running" ? id : [])),
        );
        const cancelled = new Set(
          tasks.flatMap(({ id, status }) => (status === "cancelled" ? id : [])),
        );
        return Effect.forEach(
          new Set([...known.keys(), ...tasks.map(({ id }) => id)]),
          (id) =>
            running.has(id) || projection.backgroundCommandItem(id) === undefined
              ? Effect.void
              : permit
                  .withPermit(
                    projection.settleBackgroundCommand(id, { interrupted: cancelled.has(id) }),
                  )
                  .pipe(Effect.delay(COMMAND_SETTLE_DELAY), Effect.forkIn(scope), Effect.asVoid),
          { discard: true },
        );
      };

      const handleAgentEvent = Effect.fnUntraced(function* (
        state: ThreadState,
        agentId: string,
        event: CopilotEvent,
      ) {
        const agent = state.agents.get(agentId);
        if (event.type === "subagent.started") {
          // An agent can start its own; T3 shows them all under the run.
          const { parentId } = event.data;
          const turn =
            (parentId === undefined ? undefined : state.agentTurns.get(parentId)) ?? state.turn;
          if (turn === null) return;
          const call = turn.taskCalls.get(event.data.toolCallId);
          turn.taskCalls.delete(event.data.toolCallId);
          const args: Record<string, unknown> =
            typeof call?.arguments === "object" && call.arguments !== null
              ? { ...call.arguments }
              : {};
          turn.hasSubagents = true;
          state.agentTurns.set(agentId, turn);
          state.agents.set(
            agentId,
            yield* projection.startSubagent({
              parent: turn.lane,
              parentThread: turn.input.appThread,
              modelSelection: turn.input.modelSelection,
              nativeThreadId: state.nativeId,
              agentId,
              background:
                (event.data.executionMode ?? args.mode) === "background" ||
                (parentId !== undefined && state.agents.get(parentId)?.background === true),
              toolCallId: event.data.toolCallId,
              title: event.data.agentDisplayName || event.data.agentName,
              prompt:
                typeof args.prompt === "string" ? args.prompt : event.data.agentDescription || "",
              model: event.data.model ?? null,
            }),
          );
          return;
        }
        if (agent === undefined) {
          const finished = state.finishedAgents.get(agentId);
          if (event.type !== "user.message" || finished === undefined) return;
          state.finishedAgents.delete(agentId);
          // The run that launched the agent may have stopped listening for its output.
          if (state.turn !== null) {
            state.turn.hasSubagents = true;
            state.agentTurns.set(agentId, state.turn);
          }
          state.agents.set(
            agentId,
            yield* projection.reopenSubagent(
              finished,
              state.turn?.lane ?? finished.parent,
              event.id,
              event.data.content,
            ),
          );
          // An answer already on its way can still list the agent as idle.
          return yield* readTasks(state);
        }
        switch (event.type) {
          case "subagent.completed":
            return yield* finishAgent(
              state,
              agent,
              event.data.cancelled === true ? "cancelled" : "completed",
            );
          case "subagent.configured": {
            const { model } = event.data;
            return model === undefined || model === agent.task.model
              ? undefined
              : yield* projection.setSubagentModel(agent, model);
          }
          case "subagent.failed":
            return yield* finishAgent(state, agent, "failed", event.data.error);
          case "tool.execution_start": {
            if (event.data.toolName !== "task") break;
            // Nested agents report under the run, which needs this call for their prompt.
            state.agentTurns.get(agentId)?.taskCalls.set(event.data.toolCallId, event.data);
            return;
          }
          default:
            break;
        }
        yield* handleOutput(agent.lane, event);
      });

      const settleSteer = (
        turn: ActiveTurn,
        messageId: ProviderAdapter.ProviderAdapterTurnMessage["messageId"],
      ) => {
        turn.unreadSteers.delete(messageId);
        return emit({
          type: "steer.updated",
          driver: COPILOT_PROVIDER,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          messageId,
          status: "completed",
        });
      };

      const interruptAnswer = (session: CopilotSessionHandle, turn: ActiveTurn) =>
        copilotCall("abort", () =>
          turn.compacting
            ? session.abortCompaction()
            : turn.preserveBackgroundAgents
              ? session.interruptAnswer()
              : session.abort(),
        ).pipe(Effect.ignore({ log: true }), Effect.forkIn(scope), Effect.asVoid);

      /** A message a hook or company policy refuses never becomes part of the conversation. */
      const handleBlockedMessage = Effect.fnUntraced(function* (
        state: ThreadState,
        turn: ActiveTurn,
        event: CopilotEventOf<"session.warning">,
      ) {
        const { originatingMessageId } = event.data;
        const message = withGuidance(event.data);
        const blocked =
          originatingMessageId === undefined
            ? turn.prompted
              ? undefined
              : "prompt"
            : turn.sent.get(originatingMessageId);
        if (blocked === "prompt") {
          turn.failure = makeProviderFailure({
            class: "permission_error",
            code: event.data.warningType,
            message,
          });
          return yield* settleTurn(state, turn);
        }
        if (blocked !== undefined) yield* settleSteer(turn, blocked);
        yield* projection.emitNotice(turn.lane, event.id, message);
      });

      /** Copilot can leave the chosen model by itself, and then stays on the one it moved to. */
      const handleModelChange = Effect.fnUntraced(function* (
        state: ThreadState,
        turn: ActiveTurn,
        { id, data }: CopilotEventOf<"session.model_change">,
      ) {
        const reason = MODEL_CHANGE_REASONS[data.cause ?? ""];
        const { modelSelection, threadId } = turn.input;
        const from = copilotModel(modelSelection);
        if (reason === undefined || data.newModel === from) return;
        state.applied.model = "";
        yield* emit({
          type: "thread_model_selection.updated",
          driver: COPILOT_PROVIDER,
          threadId,
          instanceId: modelSelection.instanceId,
          modelChange: { from: modelSelection.model, to: data.newModel },
          changes: [],
        });
        const name = (model: string) =>
          (options.getModels?.() ?? []).find((known) => known.id === model)?.name ?? model;
        yield* projection.emitNotice(
          turn.lane,
          id,
          `GitHub Copilot switched from ${name(from)} to ${name(data.newModel)} because ${reason}.`,
        );
      });

      const handleTurnEvent = Effect.fnUntraced(function* (
        state: ThreadState,
        turn: ActiveTurn,
        event: CopilotEvent,
      ) {
        // The turn goes on, so the last error was one Copilot recovered from.
        if (WORK_EVENTS.has(event.type)) {
          turn.failure = undefined;
          turn.rateLimited = false;
        }
        if (turn.retry !== undefined && MODEL_OUTPUT_EVENTS.has(event.type)) {
          yield* emitRetry(turn, turn.retry, "completed");
          turn.retry = undefined;
        }
        const retryReason = copilotRetryReason(event);
        if (retryReason !== undefined) {
          turn.retry = {
            startedAt: turn.retry?.startedAt ?? (yield* DateTime.now),
            failure: makeProviderFailure({
              class: "provider_error",
              message:
                retryReason === "rate_limit"
                  ? "GitHub Copilot is limiting how fast requests can be sent."
                  : "GitHub Copilot's model did not answer.",
              code: retryReason,
              retryable: true,
            }),
            retry: {
              attempt: (turn.retry?.retry.attempt ?? 0) + 1,
              maxAttempts: null,
              retryDelayMs: null,
            },
          };
          return yield* emitRetry(turn, turn.retry, "running");
        }
        if (event.type === "session.warning" && event.data.warningType === "policy_blocked") {
          return yield* handleBlockedMessage(state, turn, event);
        }
        if (
          event.type === "session.warning" &&
          event.data.warningType === "compaction_static_context_blocked"
        ) {
          // Without room for its instructions and tools Copilot goes idle, with no error of its own.
          turn.failure = makeProviderFailure({
            class: "provider_error",
            code: event.data.warningType,
            message: withGuidance(event.data),
          });
          return;
        }
        const problem = sideProblem(event);
        if (problem !== undefined) {
          return yield* projection.emitNotice(turn.lane, problem.id, problem.message);
        }
        switch (event.type) {
          case "user.message": {
            const { clientTurnId } = event.data;
            if (clientTurnId === turn.nativeTurnId) {
              if (!turn.prompted && turn.interrupted && state.session !== null) {
                yield* interruptAnswer(state.session, turn);
              }
              turn.prompted = true;
              return;
            }
            const steer = [...turn.unreadSteers].find((messageId) => messageId === clientTurnId);
            return steer === undefined ? undefined : yield* settleSteer(turn, steer);
          }
          case "assistant.idle":
            // Work begun before the prompt ends with its own idle.
            if (!turn.prompted || turn.compacting) return;
            // Copilot runs a steer that came too late as the next prompt, which still answers it.
            if (turn.unreadSteers.size > 0 && !turn.interrupted) {
              const late = [...turn.unreadSteers];
              return yield* settleTurnAfter(state, turn, STEER_SETTLE_DELAY, () =>
                late.some((messageId) => turn.unreadSteers.has(messageId)),
              );
            }
            return yield* settleTurn(state, turn);
          case "session.error": {
            const failure = turnFailure(event.data, yield* DateTime.now);
            turn.failure = failure;
            turn.rateLimited = event.data.errorType === "rate_limit";
            return yield* settleTurnAfter(
              state,
              turn,
              ERROR_SETTLE_DELAY,
              () => turn.failure === failure,
            );
          }
          case "session.model_change":
            return yield* handleModelChange(state, turn, event);
          case "session.usage_info":
            return yield* publishTurn(state, turn, "running");
          case "assistant.usage": {
            const { data } = event;
            const cutOff =
              CUT_OFF[data.contentFilterTriggered ? "content_filter" : (data.finishReason ?? "")];
            if (
              cutOff !== undefined &&
              turn.compaction === undefined &&
              data.fusion === undefined
            ) {
              yield* projection.emitNotice(turn.lane, event.id, cutOff);
            }
            if (data.model) turn.models.add(data.model);
            turn.usage = {
              inputTokens: (turn.usage?.inputTokens ?? 0) + (data.inputTokens ?? 0),
              outputTokens: (turn.usage?.outputTokens ?? 0) + (data.outputTokens ?? 0),
              cacheReadTokens: (turn.usage?.cacheReadTokens ?? 0) + (data.cacheReadTokens ?? 0),
              cacheWriteTokens: (turn.usage?.cacheWriteTokens ?? 0) + (data.cacheWriteTokens ?? 0),
              reasoningTokens: (turn.usage?.reasoningTokens ?? 0) + (data.reasoningTokens ?? 0),
            };
            return;
          }
          case "session.todos_changed":
            return yield* readTodos(state, turn);
          case "session.compaction_start": {
            if (turn.compacting && !event.ephemeral)
              turn.nativeTurnId = `${EVENT_TURN_PREFIX}${event.id}`;
            turn.compaction = { id: event.id, startedAt: yield* DateTime.now };
            return yield* projection.emitCompaction(turn.lane, turn.compaction, "running");
          }
          case "session.compaction_complete": {
            const { compaction } = turn;
            if (compaction === undefined) return;
            turn.compaction = undefined;
            const { success, outcome } = event.data;
            return yield* projection.emitCompaction(
              turn.lane,
              compaction,
              success
                ? "completed"
                : turn.interrupted || outcome === "cancelled"
                  ? "interrupted"
                  : // Only a compaction the user asked for owes them a reason.
                    outcome === "not_applicable" && !turn.compacting
                    ? "cancelled"
                    : "failed",
              event.data,
            );
          }
          case "tool.execution_start":
            // Shown as the subagent it starts.
            if (event.data.toolName === "task") {
              turn.taskCalls.set(event.data.toolCallId, event.data);
              return;
            }
            break;
          case "tool.execution_complete": {
            const call = turn.taskCalls.get(event.data.toolCallId);
            if (call === undefined) break;
            turn.taskCalls.delete(event.data.toolCallId);
            // No agent came of it, so the refused call itself is all there is to show.
            yield* projection.startTool(turn.lane, call);
            break;
          }
          default:
            break;
        }
        yield* handleOutput(turn.lane, event);
      });

      const dropWake = Effect.fnUntraced(function* (state: ThreadState) {
        const { wake, session } = state;
        if (wake === null) return;
        state.wake = null;
        for (const held of wake.held) if (held.type === "request") held.request.cancel();
        const settled = wake.held.some(
          (held) => held.type === "event" && held.event.type === "assistant.idle",
        );
        if (settled || session === null) return;
        // Copilot reports no end when only a request was held, so nothing would lift this again.
        if (wake.held.some((held) => held.type === "event")) state.discarding = "reply-and-idle";
        yield* copilotCall("abort", () => session.abort()).pipe(
          Effect.ignore({ log: true }),
          Effect.forkIn(scope),
        );
      });

      const offerWake = (state: ThreadState, wake: CopilotWake) => {
        const clear = () =>
          permit.withPermit(
            Effect.suspend(() => (state.wake === wake ? dropWake(state) : Effect.void)),
          );
        return continuationRequests.offer({
          threadId: state.appThreadId,
          providerThreadId: state.providerThread.id,
          driver: COPILOT_PROVIDER,
          detail: null,
          delivery: "adapter_buffered",
          dispatchIfCurrent: (dispatch) =>
            permit.withPermit(
              Effect.suspend(() =>
                state.wake === wake && !lost ? Effect.asSome(dispatch) : Effect.succeedNone,
              ),
            ),
          clearIfCurrent: clear,
          onRunEndedWithoutStarting: clear,
        });
      };

      /** Holds what Copilot does while no run is active, and asks T3 for a run once it works. */
      const holdForWake = Effect.fnUntraced(function* (state: ThreadState, held: ThreadInput) {
        const type = held.type === "event" ? held.event.type : undefined;
        const works = type === undefined || WORK_EVENTS.has(type);
        if (state.wake === null) {
          if (!works && type !== "system.notification" && type !== "user.message") return;
          state.wake = { held: [], offered: false };
        }
        const { wake } = state;
        if (type === "assistant.idle" && !wake.offered) {
          state.wake = null;
          return;
        }
        wake.held.push(held);
        if (!works || wake.offered) return;
        wake.offered = true;
        yield* offerWake(state, wake);
      });

      const reportMcpServer = Effect.fnUntraced(function* (
        state: ThreadState,
        server: string,
        status: CopilotEventOf<"session.mcp_server_status_changed">["data"]["status"],
      ) {
        if (status === "pending") return;
        const threadId = state.appThreadId;
        const failed = status === "failed" || status === "needs-auth";
        const gateway = failed
          ? (yield* mcpSessions.read(threadId))?.gatewaySignInRequired
          : undefined;
        const signIn =
          status === "needs-auth" || (gateway !== undefined && (yield* gateway(server)));
        yield* mcpSessions.reportStartup(
          threadId,
          options.instanceId,
          server,
          failed
            ? {
                canDisable: true,
                ...(signIn
                  ? { signIn: { threadId, providerThreadId: state.providerThread.id } }
                  : {}),
              }
            : null,
          failed ? yield* host.settings.get.pipe(Effect.orElseSucceed(() => undefined)) : undefined,
        );
      });

      /** Copilot settled a request without T3's answer, so nobody waits for one any more. */
      const dismissRequest = Effect.fnUntraced(function* (state: ThreadState, nativeId: string) {
        yield* cancelRequests(({ request }) => request.nativeRequestId === nativeId);
        const held = state.wake?.held ?? [];
        const index = held.findIndex(
          (entry) => entry.type === "request" && entry.request.nativeRequestId === nativeId,
        );
        if (index !== -1) held.splice(index, 1);
      });

      const handleThreadInput = Effect.fnUntraced(function* (
        state: ThreadState,
        input: ThreadInput,
      ) {
        if (input.type === "request") {
          const { request } = input;
          const asked = ({ tools }: CopilotLane) =>
            (request.toolCallId !== undefined && tools.has(request.toolCallId)) ||
            (request.mcpServer !== undefined &&
              [...tools.values()].some(({ start }) => start.mcpServerName === request.mcpServer));
          const agent =
            state.turn !== null && asked(state.turn.lane)
              ? undefined
              : [...state.agents.values()].find(({ lane }) => asked(lane));
          const lane = agent?.parent ?? state.turn?.lane;
          if (request.diff && request.toolCallId !== undefined) {
            const caller = agent?.lane ?? state.turn?.lane;
            if (caller) yield* projection.proposeEdit(caller, request.toolCallId, request.diff);
          }
          if (lane !== undefined) return yield* openRequest(state, request, { lane, agent });
          if (state.discarding) return request.cancel();
          return yield* holdForWake(state, input);
        }
        const { event } = input;
        if (SETTLED_REQUEST_EVENTS.has(event.type) && "requestId" in event.data) {
          return yield* dismissRequest(state, `${state.nativeId}:${event.data.requestId}`);
        }
        if (event.agentId !== undefined) {
          return yield* handleAgentEvent(state, event.agentId, event);
        }
        const message = event.type === "user.message" ? event.data : undefined;
        const clientTurnId = message?.clientTurnId;
        // A hook can refuse a sent prompt before Copilot records it.
        if (clientTurnId !== undefined) state.needsSave = false;
        if (clientTurnId !== undefined && state.droppedSteers.delete(clientTurnId)) {
          const { session, turn } = state;
          if (turn?.prompted && !turn.compacting) {
            if (message?.delivery !== "idle" && message?.delivery !== "queued") return;
            // Copilot can drain the queue after the answer and emit just one idle for both.
            if (message.delivery === "queued" && turn.lane.lastMessage !== null) {
              state.discarding = "reply";
              return;
            }
          }
          state.discarding = "reply-and-idle";
          if (session !== null && turn === null) {
            yield* copilotCall("abort", () => session.abort()).pipe(Effect.ignore({ log: true }));
          }
          return;
        }
        if (event.type === "session.background_tasks_changed") return yield* readTasks(state);
        if (event.type === "session.mcp_server_status_changed") {
          return yield* reportMcpServer(state, event.data.serverName, event.data.status);
        }
        if (event.type === "session.usage_info") {
          state.context = {
            usedTokens: event.data.currentTokens,
            maxTokens: event.data.tokenLimit,
            updatedAt: DateTime.formatIso(yield* DateTime.now),
          };
        }
        if (state.discarding) {
          const ownPrompt = clientTurnId !== undefined && clientTurnId === state.turn?.nativeTurnId;
          const sharedIdle = event.type === "assistant.idle" && state.discarding === "reply";
          if (ownPrompt || event.type === "assistant.idle") state.discarding = null;
          if (!ownPrompt && !sharedIdle) return;
        }
        if (state.turn !== null) return yield* handleTurnEvent(state, state.turn, event);
        const problem = state.wake === null ? sideProblem(event) : undefined;
        if (problem !== undefined) {
          if (state.notices.length < MAX_HELD_NOTICES) state.notices.push(problem);
          return;
        }
        yield* holdForWake(state, input);
      });

      // A session open can be waiting for approval while holding the permit needed by handleLost.
      const connectionLost = yield* Deferred.make<never, CopilotSdkError>();
      const reportLost = Effect.fnUntraced(function* (cause: CopilotSdkError) {
        if (yield* Deferred.fail(connectionLost, cause)) {
          yield* Queue.offer(inputs, { type: "lost", cause });
        }
      });

      const handleLost = Effect.fnUntraced(function* (cause: unknown) {
        if (lost) return;
        lost = true;
        const failure = makeProviderFailure({
          class: "transport_error",
          message: "GitHub Copilot stopped unexpectedly. Send a message to continue.",
        });
        for (const state of threads.values()) {
          state.session = null;
          state.wake = null;
          yield* interruptCommands(state);
          state.shells.clear();
          if (state.turn !== null) yield* finalizeTurn(state, state.turn, "failed", failure);
          yield* settleAgents(state, "interrupted");
        }
        yield* Queue.fail(
          events,
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: COPILOT_PROVIDER,
            providerSessionId: input.providerSessionId,
            cause,
          }),
        );
      });

      const handleInput = Effect.fnUntraced(function* (next: RuntimeInput) {
        switch (next.type) {
          case "thread":
            // A closed native session can still deliver what it had queued.
            if (next.state.sessionKey === next.session) {
              yield* handleThreadInput(next.state, next.input);
              if (next.input.type === "event") {
                yield* followBackgroundCommand(next.state, next.input.event);
              }
              return;
            }
            if (next.input.type === "request") next.input.request.cancel();
            return;
          case "tasks": {
            const { state } = next;
            // The list requests run concurrently. A late reply must not revive a finished shell.
            if (state.session !== next.session || state.taskRevision !== next.revision) return;
            for (const task of next.tasks) {
              const agent = task.type === "agent" ? state.agents.get(task.id) : undefined;
              if (task.type !== "agent" || agent?.reopened !== true) continue;
              if (task.status === "running") continue;
              yield* finishAgent(
                state,
                agent,
                task.status === "idle" ? "completed" : task.status,
                task.error,
              );
            }
            yield* settleEndedCommands(next.tasks, state.shells);
            const running = new Map<string, BackgroundShell>();
            for (const task of next.tasks) {
              if (task.type !== "shell" || task.status !== "running") continue;
              if (task.executionMode === "sync") continue;
              const known = state.shells.get(task.id);
              running.set(
                task.id,
                known ?? {
                  command: task.command,
                  description: task.description,
                  awaited: false,
                  needsUserAction: false,
                },
              );
            }
            const unchanged =
              running.size === state.shells.size &&
              [...running.keys()].every((id) => state.shells.has(id));
            if (unchanged) return;
            state.shells.clear();
            for (const [id, shell] of running) state.shells.set(id, shell);
            return yield* publishThread(state);
          }
          case "todos": {
            const { state, turn } = next;
            if (state.turn !== turn || turn.todoRevision !== next.revision) return;
            const steps = copilotTodoSteps(next.todos);
            if (steps.length === 0 && turn.todoPlanId === null) return;
            turn.todoPlanId ??= yield* idAllocator.allocate.plan({
              threadId: turn.input.threadId,
              runId: turn.input.runId,
              driver: COPILOT_PROVIDER,
            });
            return yield* projection.emitPlan(
              turn.lane,
              "todos",
              turn.startedAt,
              { kind: "todo_list", steps },
              turn.todoPlanId,
            );
          }
          case "compacted":
            next.turn.failure = next.failure;
            return yield* settleTurn(next.state, next.turn);
          case "lost":
            return yield* handleLost(next.cause);
        }
      });

      yield* Queue.take(inputs).pipe(
        Effect.flatMap((next) => permit.withPermit(handleInput(next))),
        Effect.catchCause((cause) => Effect.logError("copilot.event-failed", { cause })),
        Effect.forever,
        Effect.forkIn(scope),
      );
      yield* Effect.sleep(LIVENESS_INTERVAL).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            !lost &&
            (providerSession.startupPhase !== undefined || [...threads.values()].some(isBusy))
              ? copilotCall("ping", () => client.ping()).pipe(
                  // A runtime too busy to answer in time is still there.
                  Effect.timeoutOption("30 seconds"),
                  Effect.catch(reportLost),
                )
              : Effect.void,
          ),
        ),
        Effect.forever,
        Effect.forkIn(scope),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          lost = true;
          for (const pending of pendingRequests.values()) pending.request.cancel();
        }),
      );

      let listedModels: ReadonlyArray<CopilotModel> = [];
      /** A thread can start before the status check has read the catalog, or after it failed to. */
      const readModels = Effect.gen(function* () {
        const checked = options.getModels?.() ?? [];
        if (checked.length > 0) return checked;
        if (listedModels.length === 0) {
          listedModels = yield* copilotCall("models.list", () => client.models()).pipe(
            Effect.timeout(MODELS_TIMEOUT),
            Effect.tapError((cause) => Effect.logWarning("copilot.models-failed", { cause })),
            Effect.orElseSucceed(() => []),
          );
        }
        return listedModels;
      });

      let requestCount = 0;
      const sessionOptions = (
        state: ThreadState,
        startup: SessionStartup,
        selection: ModelSelection,
        config: SessionConfig,
        withheldServers: ReadonlyArray<string>,
        models: ReadonlyArray<CopilotModel>,
      ): CopilotSessionOptions => {
        const sessionKey = state.sessionKey;
        const push = (next: ThreadInput) => {
          if (lost || state.sessionKey !== sessionKey) {
            if (next.type === "request") next.request.cancel();
            return;
          }
          if (
            !startup.active ||
            (next.type === "event" && !SETTLED_REQUEST_EVENTS.has(next.event.type))
          ) {
            Queue.offerUnsafe(inputs, { type: "thread", state, session: sessionKey, input: next });
            return;
          }
          void runPromise(
            Effect.gen(function* () {
              if (!startup.active || startup.cancelled || lost) {
                if (next.type === "request") next.request.cancel();
                return;
              }
              if (next.type === "request")
                return yield* openRequest(state, next.request, { startup });
              yield* handleThreadInput(state, next);
            }).pipe(
              startup.permit.withPermit,
              Effect.catchCause((cause) => {
                if (next.type === "request") next.request.cancel();
                return Effect.logError("copilot.event-failed", { cause });
              }),
            ),
          );
        };
        const ask = <Answer>(
          nativeId: string | undefined,
          cancelled: Answer,
          build: (resolve: (answer: Answer) => void) => Omit<
            CopilotRequest,
            "nativeRequestId" | "cancel" | "toolCallId"
          > & {
            readonly toolCallId?: string | undefined;
          },
        ) => {
          const answer = new Promise<Answer>((resolve) => {
            requestCount += 1;
            push({
              type: "request",
              request: {
                toolCallId: undefined,
                ...build(resolve),
                nativeRequestId: `${state.nativeId}:${nativeId ?? requestCount}`,
                cancel: () => resolve(cancelled),
              },
            });
          });
          if (startup.active) startup.answers.push(answer);
          return answer;
        };

        const isAttachment = (file: string) => {
          const inside = path.relative(host.paths.attachmentsDir, path.resolve(config.cwd, file));
          return !inside.startsWith("..") && !path.isAbsolute(inside);
        };
        const autoApproves = (invocation: CopilotPermissionInvocation) => {
          const { promptRequest } = invocation;
          if (
            invocation.requiresHumanApproval === true ||
            invocation.hostAutoApprovalAllowed === false
          )
            return false;
          switch (promptRequest?.kind) {
            case "mcp":
              return promptRequest.serverName === T3_MCP_SERVER;
            // Accepting edits leaves the folder out of Copilot's own list, which would open it to writes.
            case "read":
              return isAttachment(promptRequest.resolvedPath ?? promptRequest.path);
            case "path":
              return promptRequest.accessKind === "read" && promptRequest.paths.every(isAttachment);
            default:
              return false;
          }
        };

        /** What the user allowed for a running call: Copilot asks for a path, then for the call itself. */
        const approved = new Map<string, string>();
        const autoTier = copilotAutoTier(selection);
        return {
          model: copilotModel(selection),
          ...(needsExperimentalMode(autoTier)
            ? { experiments: { enableExperimentalMode: true } }
            : {}),
          // Experimental mode runs a repository's own Copilot extensions without asking.
          extensions: { requireRepositoryTrust: true },
          ...(autoTier === undefined ? {} : { github: { capi: { autoTier } } }),
          clientName: "t3-code",
          workingDirectory: config.cwd,
          enableConfigDiscovery: true,
          systemMessage: { mode: "append", content: config.systemMessage },
          inference: copilotInference(selection, models),
          events: {
            streaming: true,
            includeSubAgentStreamingEvents: true,
            onEvent: (event) => {
              if (event.type === "tool.execution_complete") approved.delete(event.data.toolCallId);
              if (event.type === "session.managed_settings_resolved") {
                state.companyModel = Option.getOrUndefined(
                  decodeCompanyModelSettings(event.data.settings),
                );
                Deferred.doneUnsafe(state.companyRules, Effect.void);
              }
              push({ type: "event", event });
            },
          },
          permissions: {
            mode: copilotPermissionMode(state.policy.runtimeMode),
            ...(config.user.sandbox === undefined ? {} : { sandbox: config.user.sandbox }),
            onRequest: async (request, invocation) => {
              if (autoApproves(invocation)) return { kind: "approve-once" };
              const { toolCallId } = request;
              const operation = JSON.stringify(request);
              if (
                toolCallId !== undefined &&
                invocation.requiresHumanApproval !== true &&
                approved.get(toolCallId) === operation
              ) {
                approved.delete(toolCallId);
                return { kind: "approve-once" };
              }
              if (
                invocation.requiresHumanApproval !== true &&
                invocation.canAcceptAssistedApproval === true
              )
                return acceptAssistedApproval();
              const { promptRequest } = invocation;
              const approval = describeCopilotApproval(request, invocation);
              return ask<CopilotPermissionResult>(
                invocation.requestId,
                { kind: "user-not-available" },
                (resolve) => ({
                  toolCallId: promptRequest?.toolCallId,
                  ...(request.kind === "write" ? { diff: request.diff } : {}),
                  item: {
                    type: "approval_request",
                    requestKind: approval.requestKind,
                    prompt: approval.prompt,
                    ...(approval.reason?.trim() ? { reason: approval.reason } : {}),
                    ...(approval.appName?.trim() ? { appName: approval.appName } : {}),
                    ...(state.policy.runtimeMode === "full-access"
                      ? { fullAccessOverride: "provider_check" as const }
                      : {}),
                    ...(approval.forSession === undefined
                      ? {
                          options: CONSENT_OPTIONS,
                        }
                      : {}),
                  },
                  answer: ({ decision, feedback }) => {
                    if (decision === undefined) return false;
                    const result = copilotPermissionResult(approval, decision, feedback);
                    if (
                      promptRequest?.kind === "path" &&
                      toolCallId !== undefined &&
                      result.kind !== "reject"
                    ) {
                      approved.set(toolCallId, operation);
                    }
                    resolve({ kind: "attributed", result, decisionContext: USER_ANSWER });
                    return true;
                  },
                }),
              );
            },
          },
          interaction: {
            // Lets the agent ask several questions at once.
            askUserVariant: "elicitation",
            onUserInputRequest: (request: CopilotUserInputRequest) =>
              ask<
                ReturnType<typeof copilotQuestionAnswer> & { decisionContext?: typeof USER_ANSWER }
              >(
                request.requestId,
                { answer: "The user did not answer.", wasFreeform: true },
                (resolve) => ({
                  item: { type: "user_input_request", questions: [copilotQuestion(request)] },
                  answer: ({ answers }) => {
                    resolve({
                      ...copilotQuestionAnswer(request, answers ?? {}),
                      decisionContext: USER_ANSWER,
                    });
                    return true;
                  },
                }),
              ),
            onElicitationRequest: async (
              request: CopilotElicitation,
            ): Promise<CopilotElicitationResult> => {
              // T3 Code's own tools ask for approval this way, and only the user can give it.
              const own = await runPromise(
                mcpSessions.findApprovalRequest(state.appThreadId, request.message),
              );
              const { url } = request;
              const form =
                request.mode === "url"
                  ? undefined
                  : parseElicitationForm(request.requestedSchema, request.message, {
                      // A server's own form takes only the values it lists.
                      allowOther: !request.elicitationSource,
                    });
              if (request.mode === "url" ? url === undefined : form === undefined) {
                return { action: "decline" };
              }
              if (own !== undefined || form === undefined || form.questions.length === 0) {
                if (
                  own === undefined &&
                  request.mode !== "url" &&
                  state.applied.permissionMode === "full-access"
                ) {
                  return { action: "accept", content: {} };
                }
                const result = await ask<CopilotElicitationResult>(
                  request.requestId,
                  { action: "cancel" },
                  (resolve) => ({
                    mcpServer: request.elicitationSource,
                    item: {
                      type: "approval_request",
                      requestKind: "mcp-elicitation",
                      prompt: request.message,
                      ...(request.mode === "url" && url !== undefined ? { reason: url } : {}),
                      ...(own === undefined
                        ? request.elicitationSource?.trim()
                          ? { appName: request.elicitationSource }
                          : {}
                        : own.pushHooks === undefined
                          ? {}
                          : { pushHooks: own.pushHooks }),
                      options: CONSENT_OPTIONS,
                    },
                    answer: ({ decision }) => {
                      if (decision === undefined) return false;
                      const accepted = decision !== "decline" && decision !== "cancel";
                      resolve({
                        ...(accepted ? { action: "accept", content: {} } : { action: "decline" }),
                        decisionContext: USER_ANSWER,
                      });
                      return true;
                    },
                  }),
                );
                if (own !== undefined) {
                  await runPromise(
                    mcpSessions.answerApprovalRequests(
                      state.appThreadId,
                      request.message,
                      result.action === "accept",
                    ),
                  );
                }
                return result;
              }
              return ask<CopilotElicitationResult>(
                request.requestId,
                { action: "cancel" },
                (resolve) => ({
                  mcpServer: request.elicitationSource,
                  item: { type: "user_input_request", questions: form.questions },
                  answer: ({ answers }) => {
                    const content = answers === undefined ? undefined : form.content(answers);
                    resolve({
                      ...(content === undefined
                        ? { action: "decline" }
                        : {
                            action: "accept",
                            content: Object.fromEntries(
                              Object.entries(content).map(([name, value]) => [
                                name,
                                typeof value === "object" ? [...value] : value,
                              ]),
                            ),
                          }),
                      decisionContext: USER_ANSWER,
                    });
                    return true;
                  },
                }),
              );
            },
            ...(config.user.continueOnAutoMode
              ? { onAutoModeSwitchRequest: () => "yes" as const }
              : {}),
            onExitPlanModeRequest: (request) =>
              ask(
                request.requestId,
                { approved: false, feedback: PLAN_REVIEW_FEEDBACK },
                (resolve) => ({
                  item: {
                    type: "proposed_plan",
                    markdown: request.planContent?.trim() || request.summary,
                  },
                  answer: () => {
                    resolve({ approved: false, feedback: PLAN_REVIEW_FEEDBACK });
                    return true;
                  },
                }),
              ),
          },
          mcp: {
            servers: config.mcp === undefined ? {} : mcpServers(config.mcp),
            disabledServers: [...disabledServers(config.mcp), ...withheldServers],
          },
          skills: {
            enabled: true,
            directories: config.user.skillDirectories,
            disabledSkills: [
              ...config.user.disabledSkills,
              ...(config.mcp?.tools?.disabledSkills ?? []),
            ],
          },
          git: { coauthorEnabled: config.user.coauthor },
          state: { memory: { enabled: config.user.memory } },
          tools: {
            imageGeneration: { enabled: config.user.imageGeneration },
            ...(config.user.programmaticToolCalling === undefined
              ? {}
              : { programmaticToolCalling: { enabled: config.user.programmaticToolCalling } }),
            // It starts whatever command the project's `.github/lsp.json` names.
            ...(config.trusted ? {} : { excludedTools: ["lsp"] }),
          },
          hooks: { enableRepositoryHooks: config.trusted },
          filesystem: {
            additionalDirectories: [...config.extraRoots, host.paths.attachmentsDir],
            // A checkout's own hooks and servers run unasked, so only unrestricted threads load them.
            ...(config.trusted ? { trustWorkingDirectory: "session" as const } : {}),
          },
        };
      };

      const isOpenElsewhere = ({ nativeId }: ThreadState) =>
        copilotCall("sessions.checkInUse", () => client.isOpenElsewhere(nativeId)).pipe(
          Effect.orElseSucceed(() => false),
        );

      /** The runtime lets two processes write one session, and each then misses the other's turns. */
      const awaitClosedElsewhere = Effect.fnUntraced(function* (state: ThreadState) {
        // T3's own previous process for this thread can still be closing.
        const open = yield* isOpenElsewhere(state).pipe(
          Effect.repeat({
            while: (inUse) => inUse,
            times: 6,
            schedule: Schedule.spaced("500 millis"),
          }),
        );
        if (!open) return;
        return yield* new ProviderAdapter.ProviderAdapterThreadInUseError({
          driver: COPILOT_PROVIDER,
          providerThreadId: state.providerThread.id,
          detail: SESSION_OPEN_ELSEWHERE,
          cause: new Error(SESSION_OPEN_ELSEWHERE),
        });
      });

      const detachAbandoned = async (nativeId: string, opening: Promise<CopilotSessionHandle>) => {
        // A rejected open has no handle. A rejected detach leaves the id unsafe.
        const session = await opening.catch(() => undefined);
        try {
          await session?.disconnect();
          abandoned.delete(nativeId);
          return true;
        } catch {
          return false;
        }
      };

      /** The thread's native session under the current settings, loading it when it is not. */
      const load = Effect.fn("CopilotAdapter.load")(function* (
        state: ThreadState,
        selection: ModelSelection,
        policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
      ) {
        if (lost)
          return yield* protocolError("GitHub Copilot stopped. Send a message to continue.");
        const cleanup = abandoned.get(state.nativeId);
        if (cleanup !== undefined) {
          const detached = yield* Effect.promise(() => cleanup).pipe(
            Effect.timeoutOption(ABANDONED_OPEN_TIMEOUT),
          );
          if (Option.isNone(detached) || !detached.value) {
            // Only a fresh CLI process can safely reuse this id while detach is uncertain.
            const cause = protocolError(
              "GitHub Copilot could not close the previous session. Send your message again to retry.",
            );
            yield* Effect.uninterruptible(handleLost(cause));
            return yield* cause;
          }
        }
        state.policy = policy;
        const threadCwd = policy.cwd ?? cwd;
        const mcp = yield* McpProviderSession.withCommandsOnFirstUse(
          yield* mcpSessions.read(state.appThreadId),
          { agent: "copilot", cwd: threadCwd, environment },
        );
        const agentFeedback = yield* host.settings.get.pipe(
          Effect.map((settings) => settings.agentFeedback.mode),
          Effect.orElseSucceed(() => "off" as const),
        );
        const config: SessionConfig = {
          cwd: threadCwd,
          trusted: policy.runtimeMode === "full-access",
          extraRoots: policy.workspace?.extraRoots ?? [],
          mcp,
          user: copilotUserSettings(
            yield* copilotCall("user.settings.get", () => client.settings()),
          ),
          systemMessage: [
            t3OrchestrationSystemPrompt(
              mcp !== undefined,
              mcp?.capabilities?.has("device") === true,
              mcp?.capabilities?.has("preview") === true,
            ),
            mcp === undefined ? undefined : BACKGROUND_WAIT_INSTRUCTIONS,
            buildRuntimeInstructions({
              harness: "GitHub Copilot CLI",
              agentFeedback: mcp === undefined ? "off" : agentFeedback,
              runtimePolicy: policy,
            }),
          ]
            .filter((part) => part !== undefined)
            .join("\n\n"),
        };
        const configKey = sessionConfigKey(config);
        if (state.session !== null) {
          // Reloading ends the agent's background work, so new settings wait for that.
          if (state.shells.size > 0 || state.wake !== null || hasRunningAgents(state)) {
            return state.session;
          }
          // A session does not see what another process adds to it, so that needs a reload as well.
          if (state.configKey === configKey && !(yield* isOpenElsewhere(state))) {
            return state.session;
          }
          const previous = state.session;
          state.session = null;
          yield* copilotCall("disconnect", () => previous.disconnect()).pipe(
            Effect.ignore({ log: true }),
          );
        }
        if (state.created) yield* awaitClosedElsewhere(state);
        const sessionKey = Symbol(state.nativeId);
        // A resumed session starts its last agent's servers at once, before its trust can be read.
        const withheld = config.trusted
          ? []
          : yield* copilotCall("agents.discover", () => client.projectAgentServers(config.cwd));
        const models = yield* readModels;
        // A replacement session can still be empty after an earlier run in the app thread.
        const neverRan =
          state.needsSave ||
          (state.providerThread.firstRunOrdinal === null &&
            state.providerThread.forkedFrom === null);
        // Events can arrive before the call that opens the session returns.
        state.sessionKey = sessionKey;
        state.companyRules = Deferred.makeUnsafe();
        yield* reportStartupPhase(state.created ? "resume" : "launch");
        const startup: SessionStartup = {
          permit: yield* Semaphore.make(1),
          answers: [],
          active: true,
          cancelled: false,
        };
        let opening: Promise<CopilotSessionHandle> | undefined;
        const track = async (pending: Promise<CopilotSessionHandle>) => {
          opening = pending;
          const session = await pending;
          // The SDK can return before its callbacks finish, even after Stop interrupted load.
          for (const answer of startup.answers) await answer;
          startup.active = false;
          return session;
        };
        const openNative = (user: CopilotUserSettings) => {
          const nativeOptions = sessionOptions(
            state,
            startup,
            selection,
            { ...config, user },
            withheld,
            models,
          );
          const create = copilotCall("session.create", () =>
            track(client.createSession({ ...nativeOptions, sessionId: state.nativeId })),
          );
          return state.created
            ? copilotCall("session.resume", () =>
                track(
                  client.resumeSession(state.nativeId, {
                    ...nativeOptions,
                    suppressResumeEvent: true,
                  }),
                ),
              ).pipe(
                Effect.catchIf(
                  (error) => error.reason === "session_missing" && neverRan,
                  () => {
                    state.needsSave = true;
                    return create;
                  },
                ),
              )
            : create;
        };
        const session = yield* openNative(config.user).pipe(
          Effect.catchIf(
            (error) => config.user.sandbox !== undefined && refusesSandbox(error),
            () => openNative({ ...config.user, sandbox: undefined }),
          ),
          Effect.raceFirst(Deferred.await(connectionLost)),
          Effect.onExit((exit) =>
            startup.permit.withPermit(
              Effect.gen(function* () {
                startup.active = false;
                startup.answers.length = 0;
                if (exit._tag === "Failure") {
                  state.sessionKey = Symbol("failed");
                  if (opening !== undefined) {
                    abandoned.set(state.nativeId, detachAbandoned(state.nativeId, opening));
                  }
                  yield* cancelRequests((pending) => pending.startup === startup);
                }
                yield* reportStartupPhase(undefined);
              }),
            ),
          ),
        );
        state.rules = config.user.rules;
        const agent = state.created ? null : undefined;
        state.created = true;
        if (!config.trusted) {
          const trusted = yield* copilotCall("folderTrust.isTrusted", () =>
            session.trustsProject(config.cwd),
          ).pipe(
            Effect.tapError((cause) => Effect.logWarning("copilot.trust-check-failed", { cause })),
            Effect.orElseSucceed(() => false),
          );
          yield* copilotCall("project.commands", () =>
            trusted
              ? session.allowProjectCommands(
                  withheld.filter((server) => !disabledServers(config.mcp).includes(server)),
                )
              : session.withholdAgentServers(),
          );
        }
        state.session = session;
        state.choseTier ||= copilotAutoTier(selection) !== undefined;
        state.configKey = configKey;
        state.applied = {
          model: modelKey(selection, copilotInference(selection, models)),
          permissionMode: "",
          agentMode: "",
          agent,
        };
        if (startup.cancelled || lost)
          return yield* protocolError("GitHub Copilot startup was cancelled");
        return session;
      });

      const applySettings = Effect.fnUntraced(function* (
        state: ThreadState,
        session: CopilotSessionHandle,
        selection: ModelSelection,
        policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
      ) {
        // Each value is forgotten first: Stop can cut a change off after Copilot has made it.
        const agent = copilotAgent(selection);
        if (state.applied.agent !== agent) {
          state.applied.agent = null;
          // An agent can bring a model of its own; the thread's choice wins.
          state.applied.model = "";
          if (!(yield* copilotCall("agent.select", () => session.selectAgent(agent)))) {
            return yield* protocolError(
              `This project has no GitHub Copilot agent named "${agent}". Choose another agent.`,
            );
          }
          state.applied.agent = agent;
        }
        const { companyModel } = state;
        const inference = copilotInference(
          withCompanyOptions(selection, companyModel),
          yield* readModels,
        );
        const model = modelKey(selection, inference);
        if (state.applied.model !== model) {
          const isAuto = copilotModel(selection) === COPILOT_AUTO_MODEL;
          const chosenTier = copilotAutoTier(selection);
          const autoTier = chosenTier ?? companyAutoTier(companyModel);
          // Copilot already runs the company's tier, and refuses one the plan lacks when asked.
          const keepsTier = chosenTier === undefined && autoTier !== null && !state.choseTier;
          state.applied.model = "";
          if (chosenTier !== undefined) state.choseTier = true;
          yield* copilotCall("model.switch", () =>
            session.switchModel(copilotModel(selection), {
              ...inference,
              ...(isAuto && !keepsTier ? { autoTier } : {}),
            }),
          ).pipe(
            Effect.mapError((error) => {
              const { operation, reason, cause } = error;
              return isAuto &&
                reason === "request_failed" &&
                errorText(cause).includes(MISSING_AUTH)
                ? new CopilotSdkError({ operation, reason: "not_signed_in", cause })
                : error;
            }),
          );
          if (isAuto) state.choseTier = chosenTier !== undefined;
          state.applied.model = model;
        }
        if (state.applied.permissionMode !== policy.runtimeMode) {
          state.applied.permissionMode = "";
          const requested = copilotPermissionMode(policy.runtimeMode);
          const setMode = copilotCall("permissions.setMode", () =>
            session.setPermissionMode(requested, state.rules, {
              autoAcceptEdits: policy.runtimeMode === "auto-accept-edits",
              extraRoots: policy.workspace?.extraRoots ?? [],
              attachmentsDir: host.paths.attachmentsDir,
            }),
          );
          let effective = yield* setMode;
          if (effective !== requested) {
            // Copilot also refuses a mode while it is still reading the company's rules.
            yield* Deferred.await(state.companyRules).pipe(
              Effect.timeoutOption(COMPANY_RULES_TIMEOUT),
              // An account without a company never hears back, and needs to wait only once.
              Effect.andThen(Deferred.succeed(state.companyRules, undefined)),
            );
            effective = yield* setMode;
          }
          state.applied.permissionMode =
            effective === requested ? policy.runtimeMode : "approval-required";
          if (effective !== requested) {
            state.notices.push({
              id: "permission-mode",
              message:
                "GitHub Copilot does not allow this access mode, usually because of a company policy. It asks before each action instead.",
            });
          }
        }
        const agentMode = copilotAgentMode(policy.interactionMode);
        if (state.applied.agentMode !== agentMode) {
          state.applied.agentMode = "";
          yield* copilotCall("mode.set", () => session.setAgentMode(agentMode));
          state.applied.agentMode = agentMode;
        }
      });

      const register = (
        providerThread: OrchestrationV2ProviderThread,
        appThreadId: ThreadId,
        created: boolean,
      ): Effect.Effect<ThreadState, ProviderAdapter.ProviderAdapterProtocolError> =>
        Effect.suspend(() => {
          const nativeId = providerThread.nativeThreadRef?.nativeId;
          if (nativeId == null) {
            return Effect.fail(
              protocolError(`Provider thread ${providerThread.id} has no Copilot session id`),
            );
          }
          const existing = threads.get(nativeId);
          if (existing !== undefined) {
            existing.appThreadId = appThreadId;
            existing.providerThread = {
              ...providerThread,
              pendingBackgroundTasks: existing.providerThread.pendingBackgroundTasks,
            };
            return Effect.succeed(existing);
          }
          const state: ThreadState = {
            nativeId,
            providerThread,
            appThreadId,
            created,
            needsSave: !created,
            session: null,
            sessionKey: Symbol(nativeId),
            configKey: "",
            rules: undefined,
            companyModel: undefined,
            choseTier: false,
            companyRules: Deferred.makeUnsafe(),
            applied: { model: "", permissionMode: "", agentMode: "", agent: null },
            policy: input.runtimePolicy,
            turn: null,
            wake: null,
            discarding: null,
            droppedSteers: new Set(),
            agents: new Map(),
            finishedAgents: new Map(),
            agentTurns: new Map(),
            notices: [],
            taskRevision: 0,
            shells: new Map(),
            context: undefined,
          };
          threads.set(nativeId, state);
          return Effect.succeed(state);
        });
      const registerExisting = (providerThread: OrchestrationV2ProviderThread) =>
        register(providerThread, providerThread.appThreadId ?? input.threadId, true);

      const makeProviderThread = Effect.fnUntraced(function* (
        nativeId: string,
        thread: Pick<OrchestrationV2ProviderThread, "appThreadId" | "ownerNodeId" | "forkedFrom">,
      ) {
        const now = yield* DateTime.now;
        const providerThread: OrchestrationV2ProviderThread = {
          ...thread,
          id: idAllocator.derive.providerThread({
            driver: COPILOT_PROVIDER,
            nativeThreadId: nativeId,
          }),
          driver: COPILOT_PROVIDER,
          providerInstanceId: options.instanceId,
          providerSessionId: input.providerSessionId,
          nativeThreadRef: nativeRef(nativeId),
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          createdAt: now,
          updatedAt: now,
        };
        return providerThread;
      });

      const opened = Effect.fnUntraced(function* (state: ThreadState) {
        state.providerThread = {
          ...state.providerThread,
          providerSessionId: input.providerSessionId,
          status: "idle",
          updatedAt: yield* DateTime.now,
        };
        return state.providerThread;
      });

      const resolveMessage = Effect.fnUntraced(function* (
        session: CopilotSessionHandle,
        message: ProviderAdapter.ProviderAdapterTurnMessage,
        inlineContextLength?: number,
      ) {
        const text = yield* expandCommands(session, message.text, inlineContextLength);
        const prompt = yield* providerMessageTextWithAttachmentPaths({
          text,
          attachments: message.attachments,
          resolveAttachmentPath: host.resolveAttachmentPath,
          resolveExtractedTextPath: host.resolveExtractedTextPath,
        });
        const attachments = yield* copilotImages({
          attachments: message.attachments,
          resolveAttachmentPath: host.resolveAttachmentPath,
          fileSystem,
          unreadable: (id, cause) =>
            protocolError(`Failed to read attachment '${id}'`, {
              reason: "attachment_unreadable",
              ...(cause === undefined ? {} : { cause }),
            }),
        });
        if (prompt.trim().length === 0) {
          return yield* protocolError("A GitHub Copilot turn needs text or attachments");
        }
        return {
          prompt,
          ...(text === message.text ? {} : { displayPrompt: message.text }),
          ...(attachments.length === 0 ? {} : { attachments }),
        } satisfies CopilotMessageOptions;
      });

      /** A request to a dead runtime fails at once, and only a new session can replace it. */
      const reportIfLost = copilotCall("ping", () => client.ping()).pipe(
        Effect.timeoutOption("2 seconds"),
        Effect.catch(reportLost),
        Effect.asVoid,
      );

      const beginTurn = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterTurnInput,
        compactOnly: boolean,
      ) {
        const state = yield* register(turnInput.providerThread, turnInput.threadId, true);
        if (state.turn !== null) {
          return yield* protocolError(
            `GitHub Copilot turn ${state.turn.providerTurnId} is still active`,
            { reason: "previous_turn_active" },
          );
        }
        const { message } = turnInput;
        const instructions = turnInput.resume === true ? undefined : compactInstructions(message);
        const compacting = compactOnly || instructions !== undefined;
        const adopts =
          !compacting && message.createdBy === "agent" && message.creationSource === "provider";
        const suppressInit =
          !adopts && !compacting && !turnInput.resume && SUPPRESS_INIT.test(message.text);
        if (suppressInit && message.attachments.length > 0) {
          return yield* new CopilotSdkError({
            operation: "commands.invoke",
            reason: "init_suppress_attachments",
          });
        }
        const session = yield* load(state, turnInput.modelSelection, turnInput.runtimePolicy);
        yield* applySettings(state, session, turnInput.modelSelection, turnInput.runtimePolicy);
        const prompt =
          adopts || compacting || suppressInit
            ? undefined
            : yield* resolveMessage(
                session,
                turnInput.resume === true ? { ...message, text: RESUME_PROMPT } : message,
                turnInput.inlineContextLength,
              );
        const { wake } = state;
        // Only stored events can be rewound to, so an ephemeral one cannot name the turn.
        const wakeEvent = wake?.held.find(
          (held) => held.type === "event" && held.event.ephemeral !== true,
        );
        const nativeTurnId =
          adopts && wakeEvent?.type === "event"
            ? `${EVENT_TURN_PREFIX}${wakeEvent.event.id}`
            : turnInput.attemptId;
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: COPILOT_PROVIDER,
          nativeTurnId: `${state.nativeId}:${nativeTurnId}`,
        });
        const turn: ActiveTurn = {
          input: turnInput,
          nativeTurnId,
          providerTurnId,
          lane: {
            ...makeLane({
              key: nativeTurnId,
              threadId: turnInput.threadId,
              runId: turnInput.runId,
              rootNodeId: turnInput.rootNodeId,
              providerThreadId: turnInput.providerThread.id,
              providerTurnId,
              ordinalBase: turnInput.providerTurnOrdinal * 100,
            }),
            runId: turnInput.runId,
          },
          startedAt: yield* DateTime.now,
          completed: yield* Deferred.make<void>(),
          prompted: false,
          compacting,
          unreadSteers: new Set(),
          sent: new Map(),
          models: new Set(),
          taskCalls: new Map(),
          usage: undefined,
          todoRevision: 0,
          todoPlanId: null,
          compaction: undefined,
          hasSubagents: false,
          failure: undefined,
          rateLimited: false,
          retry: undefined,
          interrupted: false,
          preserveBackgroundAgents: false,
        };
        if (turnInput.onPromptOffer !== undefined) yield* turnInput.onPromptOffer;
        // Save first so an interrupted save leaves the preference untouched.
        if (suppressInit && state.needsSave) {
          yield* initSuppressCall("sessions.save", () => client.saveSession(state.nativeId));
          state.needsSave = false;
        }
        const reply = suppressInit
          ? yield* initSuppressCall("commands.invoke", () => session.suppressInitSuggestion())
          : undefined;
        state.turn = turn;
        if (prompt !== undefined) {
          yield* copilotCall("session.send", () =>
            // A queued message waits until every background shell and agent has ended.
            session.send({ ...prompt, mode: "immediate", clientTurnId: nativeTurnId }),
          ).pipe(
            Effect.map((id) => turn.sent.set(id, "prompt")),
            Effect.onError(() =>
              Effect.sync(() => {
                state.turn = null;
              }),
            ),
          );
        } else {
          turn.prompted = true;
        }
        yield* publishTurn(state, turn, "running");
        state.providerThread = {
          ...state.providerThread,
          providerSessionId: input.providerSessionId,
          status: "active",
        };
        yield* publishThread(state);
        for (const { id, message } of state.notices.splice(0)) {
          yield* projection.emitNotice(turn.lane, id, message);
        }
        if (reply !== undefined) {
          yield* projection.completeText(turn.lane, "assistant", "command", reply);
          return yield* settleTurn(state, turn);
        }
        if (compacting) {
          yield* copilotCall("history.compact", () =>
            session.compact(instructions || undefined),
          ).pipe(
            Effect.match({
              onFailure: (cause) => ({ failure: callFailure(cause) }),
              onSuccess: (success) =>
                success
                  ? {}
                  : {
                      failure: makeProviderFailure({
                        class: "provider_error",
                        message: "GitHub Copilot could not compact this conversation.",
                      }),
                    },
            }),
            Effect.flatMap((result) =>
              Queue.offer(inputs, { type: "compacted", state, turn, ...result }),
            ),
            Effect.forkIn(scope),
          );
          return;
        }
        state.wake = null;
        // What is left once the first idle ends this turn starts the next wake.
        for (const held of wake?.held ?? []) yield* handleThreadInput(state, held);
        if (adopts && wake === null) yield* settleTurn(state, turn);
      });

      const startTurn = (compacting: boolean) =>
        Effect.fn("CopilotAdapter.startTurn")(
          function* (turnInput: ProviderAdapter.ProviderAdapterTurnInput) {
            yield* permit
              .withPermit(beginTurn(turnInput, compacting))
              .pipe(Effect.tapError(() => reportIfLost));
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.mapError((cause) =>
                cause._tag === "ProviderAdapterTurnStartError"
                  ? cause
                  : new ProviderAdapter.ProviderAdapterTurnStartError({
                      driver: COPILOT_PROVIDER,
                      threadId: turnInput.threadId,
                      providerThreadId: turnInput.providerThread.id,
                      runId: turnInput.runId,
                      cause,
                    }),
              ),
            ),
        );

      const stateFor = (providerThread: OrchestrationV2ProviderThread) => {
        const nativeId = providerThread.nativeThreadRef?.nativeId;
        return nativeId == null ? undefined : threads.get(nativeId);
      };

      /** Where Copilot's history goes on after `keep`, or undefined when nothing follows it. */
      const eventAfterTurn = (
        history: ReadonlyArray<CopilotEvent>,
        turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
        keep: Pick<OrchestrationV2ProviderTurn, "providerThreadId" | "ordinal">,
      ) => {
        const later = turns
          .filter(
            (turn) =>
              turn.providerThreadId === keep.providerThreadId && turn.ordinal > keep.ordinal,
          )
          .toSorted((left, right) => left.ordinal - right.ordinal);
        for (const { nativeTurnRef } of later) {
          const id = nativeTurnRef?.nativeId;
          // Passing over a turn that may be in the history would leave its messages behind.
          if (id == null) {
            return Effect.fail(
              protocolError("GitHub Copilot could not locate the next turn in its history."),
            );
          }
          const start = history.find(
            (event) =>
              event.agentId === undefined &&
              (`${EVENT_TURN_PREFIX}${event.id}` === id ||
                (event.type === "user.message" && event.data.clientTurnId === id)),
          );
          // A turn that failed before Copilot read its prompt left nothing there.
          if (start !== undefined) return Effect.succeed(start.id);
        }
        return Effect.undefined;
      };

      const endShells = ({ session }: ThreadState) =>
        session === null
          ? Effect.void
          : copilotCall("tasks.end", () => session.endShells()).pipe(
              Effect.timeout(INTERRUPT_TIMEOUT_MS),
              Effect.ignore({ log: true }),
            );

      const stopBackgroundWork = Effect.fnUntraced(function* (state: ThreadState) {
        yield* endShells(state);
        yield* settleAgents(state, "interrupted");
        yield* interruptCommands(state);
        yield* cancelTasks(state, [...state.shells.keys()]);
        yield* dropWake(state);
      });

      /** Files are restored once this returns, so nothing may still be writing to them. */
      const confirmBackgroundWorkStopped = Effect.fnUntraced(function* (state: ThreadState) {
        const { session } = state;
        const ids = [...state.agents.keys(), ...state.shells.keys()];
        if (session === null || ids.length === 0) return;
        yield* endShells(state);
        const unconfirmed = yield* Effect.filter(
          ids,
          (id) => stopTask(state, id).pipe(Effect.isFailure),
          { concurrency: "unbounded" },
        );
        if (unconfirmed.length === 0) return;
        // Work that ended by itself cannot be cancelled either.
        const tasks = yield* copilotCall("tasks.list", () => session.tasks());
        if (tasks.some(({ id, status }) => status === "running" && unconfirmed.includes(id))) {
          return yield* protocolError(
            "GitHub Copilot did not stop its background work, so nothing was rewound. Try again.",
          );
        }
      });

      const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
        instanceId: options.instanceId,
        driver: COPILOT_PROVIDER,
        providerSessionId: input.providerSessionId,
        providerSession,
        events: Stream.fromQueue(events),
        backgroundTasksEndWithProcess: true,
        reportsSteerAcceptance: true,
        getModelContextWindow: (selection) =>
          selection.instanceId === options.instanceId
            ? copilotContextWindow(selection, options.getModels?.() ?? [])
            : undefined,
        hasPendingBackgroundWork: Effect.sync(() => [...threads.values()].some(isBusy)),
        hasPendingBackgroundWorkForThread: (providerThread, probe) =>
          Effect.sync(() => {
            const state = stateFor(providerThread);
            return (
              state !== undefined &&
              (state.shells.size > 0 ||
                state.wake !== null ||
                (probe?.includeSubagents === true && hasRunningAgents(state)))
            );
          }),
        owesBackgroundWake: (providerThread) =>
          Effect.sync(() => (stateFor(providerThread)?.wake ?? null) !== null),
        ensureThread: Effect.fn("CopilotAdapter.ensureThread")(
          function* (threadInput: ProviderAdapter.ProviderAdapterEnsureThreadInput) {
            const { existingProviderThread } = threadInput;
            if (
              existingProviderThread?.nativeThreadRef?.nativeId != null &&
              threadInput.forceNewNativeThread !== true
            ) {
              const state = yield* register(existingProviderThread, threadInput.threadId, true);
              yield* permit.withPermit(
                load(state, threadInput.modelSelection, threadInput.runtimePolicy),
              );
              return yield* opened(state);
            }
            const created = yield* makeProviderThread(yield* randomUuidV4, {
              appThreadId: threadInput.threadId,
              ownerNodeId: null,
              forkedFrom: null,
            });
            const providerThread: OrchestrationV2ProviderThread =
              existingProviderThread === undefined
                ? created
                : {
                    ...existingProviderThread,
                    providerSessionId: created.providerSessionId,
                    nativeThreadRef: created.nativeThreadRef,
                    nativeConversationHeadRef: null,
                    status: created.status,
                    updatedAt: created.updatedAt,
                  };
            // Copilot gets the session with its first turn, whose settings it then starts under.
            yield* register(providerThread, threadInput.threadId, false);
            return providerThread;
          },
          (effect, threadInput) =>
            effect.pipe(
              Effect.mapError((cause) =>
                cause._tag === "ProviderAdapterThreadInUseError"
                  ? cause
                  : new ProviderAdapter.ProviderAdapterEnsureThreadError({
                      driver: COPILOT_PROVIDER,
                      threadId: threadInput.threadId,
                      cause,
                    }),
              ),
            ),
        ),
        resumeThread: Effect.fn("CopilotAdapter.resumeThread")(
          function* (threadInput) {
            const { providerThread } = threadInput;
            const state = yield* register(
              providerThread,
              threadInput.threadId ?? providerThread.appThreadId ?? input.threadId,
              true,
            );
            yield* permit.withPermit(
              load(
                state,
                threadInput.modelSelection ?? input.modelSelection,
                threadInput.runtimePolicy ?? input.runtimePolicy,
              ),
            );
            return yield* opened(state);
          },
          (effect, threadInput) =>
            effect.pipe(
              Effect.mapError((cause) =>
                cause._tag === "ProviderAdapterThreadInUseError"
                  ? cause
                  : new ProviderAdapter.ProviderAdapterResumeThreadError({
                      driver: COPILOT_PROVIDER,
                      providerSessionId: input.providerSessionId,
                      providerThreadId: threadInput.providerThread.id,
                      cause,
                    }),
              ),
            ),
        ),
        startTurn: startTurn(false),
        resumeTurn: (resume) => startTurn(false)(ProviderAdapter.resumeTurnInput(resume)),
        applyThreadTitle: ({ providerThread, title }) =>
          Effect.suspend(() => {
            const session = stateFor(providerThread)?.session;
            return session == null
              ? Effect.void
              : copilotCall("name.set", () => session.rename(title)).pipe(
                  Effect.ignore({ log: true }),
                );
          }),
        compactThread: startTurn(true),
        steerTurn: Effect.fn("CopilotAdapter.steerTurn")(
          function* (steer: ProviderAdapter.ProviderAdapterSteerInput) {
            yield* permit.withPermit(
              Effect.gen(function* () {
                const state = stateFor(steer.providerThread);
                const turn = state?.turn;
                const session = state?.session;
                if (
                  turn == null ||
                  session == null ||
                  turn.providerTurnId !== steer.providerTurnId ||
                  turn.interrupted ||
                  turn.compacting ||
                  // Declined, it runs as a turn of its own once this one ends.
                  compactInstructions(steer.message) !== undefined ||
                  SUPPRESS_INIT.test(steer.message.text)
                ) {
                  return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                    driver: COPILOT_PROVIDER,
                    providerThreadId: steer.providerThread.id,
                    providerTurnId: steer.providerTurnId,
                  });
                }
                const { messageId } = steer.message;
                const prompt = yield* resolveMessage(session, steer.message);
                turn.unreadSteers.add(messageId);
                yield* copilotCall("session.steer", () =>
                  session.send({ ...prompt, mode: "immediate", clientTurnId: messageId }),
                ).pipe(
                  Effect.map((id) => turn.sent.set(id, messageId)),
                  Effect.onError(() => Effect.sync(() => turn.unreadSteers.delete(messageId))),
                );
              }),
            );
          },
          (effect, steer) =>
            effect.pipe(
              Effect.mapError((cause) =>
                cause._tag === "ProviderAdapterSteerDeclinedError"
                  ? cause
                  : new ProviderAdapter.ProviderAdapterSteerRunError({
                      driver: COPILOT_PROVIDER,
                      providerThreadId: steer.providerThread.id,
                      providerTurnId: steer.providerTurnId,
                      cause,
                    }),
              ),
            ),
        ),
        interruptTurn: Effect.fn("CopilotAdapter.interruptTurn")(
          function* (interrupt: ProviderAdapter.ProviderAdapterInterruptInput) {
            const stopsAll = interrupt.requestRuntimeRestart === true;
            const active = yield* permit.withPermit(
              Effect.gen(function* () {
                const state = stateFor(interrupt.providerThread);
                if (state === undefined) return undefined;
                // A user Stop ends what the agent left running too; a steer leaves it alone.
                if (stopsAll) yield* stopBackgroundWork(state);
                const { turn, session } = state;
                if (turn?.providerTurnId !== interrupt.providerTurnId || session === null) {
                  return undefined;
                }
                turn.interrupted = true;
                turn.preserveBackgroundAgents = !stopsAll;
                yield* cancelTurnRequests(turn);
                // Copilot ignores an early abort. Its user.message event delivers a pending Stop.
                if (turn.prompted) yield* interruptAnswer(session, turn);
                return turn;
              }),
            );
            if (active === undefined) {
              if (stopsAll) return;
              return yield* protocolError(
                `GitHub Copilot turn ${interrupt.providerTurnId} is not active`,
              );
            }
            yield* Deferred.await(active.completed).pipe(
              Effect.timeoutOrElse({
                duration: INTERRUPT_TIMEOUT_MS,
                orElse: () =>
                  Effect.fail(
                    new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                      driver: COPILOT_PROVIDER,
                      providerThreadId: interrupt.providerThread.id,
                      providerTurnId: interrupt.providerTurnId,
                      timeoutMs: INTERRUPT_TIMEOUT_MS,
                    }),
                  ),
              }),
            );
          },
          (effect, interrupt) =>
            effect.pipe(
              Effect.mapError((cause) =>
                cause._tag === "ProviderAdapterInterruptTimeoutError"
                  ? cause
                  : new ProviderAdapter.ProviderAdapterInterruptError({
                      driver: COPILOT_PROVIDER,
                      providerThreadId: interrupt.providerThread.id,
                      providerTurnId: interrupt.providerTurnId,
                      cause,
                    }),
              ),
            ),
        ),
        stopTask: ({ providerThread, taskId }) =>
          Effect.suspend(() => {
            const state = stateFor(providerThread);
            return state?.shells.has(taskId) === true ? stopTask(state, taskId) : Effect.void;
          }),
        awaitBackgroundTasks: ({ providerThread, taskIds, awaited, needsUserAction }) =>
          permit.withPermit(
            Effect.gen(function* () {
              const state = stateFor(providerThread);
              const matched = [...new Set(taskIds)].filter((taskId) => {
                const shell = state?.shells.get(taskId);
                if (shell === undefined) return false;
                shell.awaited = awaited;
                shell.needsUserAction = awaited && needsUserAction === true;
                return true;
              });
              if (state !== undefined && matched.length > 0) yield* publishThread(state);
              return { matched };
            }),
          ),
        stopSubagent: ({ providerThread, nativeTaskId, requestedAt }) =>
          Effect.suspend(() => {
            const state = stateFor(providerThread);
            const agent = state?.agents.get(nativeTaskId);
            if (state === undefined || agent === undefined) return Effect.void;
            if (
              requestedAt !== undefined &&
              agent.task.startedAt !== null &&
              DateTime.isGreaterThan(agent.task.startedAt, requestedAt)
            )
              return Effect.void;
            return stopTask(state, nativeTaskId);
          }),
        unloadThread: ({ providerThread }) =>
          permit.withPermit(
            Effect.gen(function* () {
              const state = stateFor(providerThread);
              if (state === undefined) return;
              const { session } = state;
              threads.delete(state.nativeId);
              state.sessionKey = Symbol("unloaded");
              state.session = null;
              if (session === null) return;
              yield* copilotCall("disconnect", () => session.disconnect()).pipe(
                Effect.ignore({ log: true }),
              );
            }),
          ),
        respondToRuntimeRequest: Effect.fn("CopilotAdapter.respondToRuntimeRequest")(
          function* (response: ProviderAdapter.ProviderAdapterRuntimeRequestResponseInput) {
            const startup = pendingRequests.get(response.requestId)?.startup;
            yield* (startup?.permit ?? permit).withPermit(
              Effect.gen(function* () {
                const pending = pendingRequests.get(response.requestId);
                if (pending === undefined) {
                  return yield* protocolError(`No pending request ${response.requestId}`);
                }
                if (!pending.request.answer(response)) {
                  return yield* protocolError(`Request ${response.requestId} needs a decision`);
                }
                yield* resolveRequest(pending, "resolved");
                if (response.decision !== "cancel") return;
                if (startup) {
                  startup.cancelled = true;
                  return yield* cancelRequests((other) => other.startup === startup);
                }
                const state = [...threads.values()].find(({ turn }) => turn?.lane === pending.lane);
                const session = state?.session;
                if (state?.turn == null || session == null) return;
                state.turn.interrupted = true;
                yield* copilotCall("abort", () => session.abort()).pipe(
                  Effect.ignore({ log: true }),
                  Effect.forkIn(scope),
                );
              }),
            );
          },
          (effect, response) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                    driver: COPILOT_PROVIDER,
                    requestId: response.requestId,
                    cause,
                  }),
              ),
            ),
        ),
        readThreadSnapshot: Effect.fn("CopilotAdapter.readThreadSnapshot")(
          function* ({ providerThread }) {
            const state = yield* registerExisting(providerThread);
            const session =
              state.session ??
              (yield* permit.withPermit(load(state, input.modelSelection, state.policy)));
            const history = yield* copilotCall("session.events", () => session.events());
            const now = yield* DateTime.now;
            const messages = history.flatMap(
              (event): ReadonlyArray<OrchestrationV2ConversationMessage> => {
                if (event.agentId !== undefined) return [];
                if (event.type !== "user.message" && event.type !== "assistant.message") return [];
                const text = event.data.content;
                if (text.trim().length === 0) return [];
                const role = event.type === "user.message" ? "user" : "assistant";
                return [
                  {
                    createdBy: role === "user" ? "user" : "agent",
                    creationSource: "provider",
                    id: idAllocator.derive.messageFromProviderItem({
                      driver: COPILOT_PROVIDER,
                      nativeItemId: `${state.nativeId}:${event.id}`,
                    }),
                    threadId: state.appThreadId,
                    runId: null,
                    nodeId: null,
                    role,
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
              providerThread: { ...state.providerThread, updatedAt: now },
              messages,
              runtimeRequests: [],
            };
          },
          (effect, { providerThread }) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                    driver: COPILOT_PROVIDER,
                    providerThreadId: providerThread.id,
                    cause,
                  }),
              ),
            ),
        ),
        mcpSignIn: makeMcpSignIn((providerThread) =>
          Effect.gen(function* () {
            const state = yield* registerExisting(providerThread);
            return (
              state.session ??
              (yield* permit.withPermit(load(state, input.modelSelection, state.policy)))
            );
          }).pipe(
            Effect.mapError((cause) =>
              protocolError("GitHub Copilot could not open this conversation", { cause }),
            ),
          ),
        ),
        rollbackThread: Effect.fn("CopilotAdapter.rollbackThread")(
          function* (rollback: ProviderAdapter.ProviderAdapterRollbackThreadInput) {
            return yield* permit.withPermit(
              Effect.gen(function* () {
                const { target } = rollback;
                const state = yield* registerExisting(rollback.providerThread);
                if (state.turn !== null) {
                  return yield* protocolError(
                    `Cannot roll back while turn ${state.turn.providerTurnId} is active`,
                  );
                }
                // Work the discarded turns left running must not wake the rewound thread.
                yield* confirmBackgroundWorkStopped(state);
                yield* stopBackgroundWork(state);
                state.context = undefined;
                if (state.created) {
                  const session = yield* load(state, input.modelSelection, state.policy);
                  const history = yield* copilotCall("session.events", () => session.events());
                  const { id: providerThreadId, forkedFrom } = state.providerThread;
                  const eventId =
                    target.type === "thread_start" && forkedFrom === null
                      ? history.find(
                          (event) => event.type === "user.message" && event.agentId === undefined,
                        )?.id
                      : yield* eventAfterTurn(
                          history,
                          rollback.providerThreadTurns,
                          // A fork starts after the messages it copied, which it keeps.
                          target.type === "thread_start"
                            ? { providerThreadId, ordinal: 0 }
                            : target.providerTurn,
                        );
                  if (eventId !== undefined) {
                    yield* copilotCall("history.truncate", () => session.truncate(eventId));
                  }
                }
                return {
                  providerThread: yield* opened(state),
                  messages: [],
                  runtimeRequests: [],
                };
              }),
            );
          },
          (effect, rollback) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRollbackThreadError({
                    driver: COPILOT_PROVIDER,
                    providerThreadId: rollback.providerThread.id,
                    checkpointId: rollback.target.checkpointId,
                    cause,
                  }),
              ),
            ),
        ),
        forkThread: Effect.fn("CopilotAdapter.forkThread")(
          function* (fork: ProviderAdapter.ProviderAdapterForkThreadInput) {
            const { sourceProviderThread: source, providerTurnId } = fork;
            const state = yield* registerExisting(source);
            const session =
              state.session ??
              (yield* permit.withPermit(
                load(
                  state,
                  fork.modelSelection ?? input.modelSelection,
                  fork.runtimePolicy ?? input.runtimePolicy,
                ),
              ));
            const turns = fork.sourceProviderTurns ?? [];
            const boundary = turns.find((turn) => turn.id === providerTurnId);
            if (providerTurnId !== undefined && boundary === undefined) {
              return yield* protocolError(`Provider turn ${providerTurnId} is not in this thread`);
            }
            const toEventId =
              boundary === undefined
                ? undefined
                : yield* eventAfterTurn(
                    yield* copilotCall("session.events", () => session.events()),
                    turns,
                    boundary,
                  );
            const nativeId = yield* copilotCall("sessions.fork", () =>
              client.forkSession(state.nativeId, toEventId),
            );
            const providerThread = yield* makeProviderThread(nativeId, {
              appThreadId: fork.targetThreadId,
              ownerNodeId: fork.ownerNodeId ?? null,
              forkedFrom: {
                providerThreadId: source.id,
                ...(providerTurnId === undefined ? {} : { providerTurnId }),
              },
            });
            yield* register(providerThread, fork.targetThreadId, true);
            return providerThread;
          },
          (effect, fork) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterForkThreadError({
                    driver: COPILOT_PROVIDER,
                    providerThreadId: fork.sourceProviderThread.id,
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
              driver: COPILOT_PROVIDER,
              providerSessionId: input.providerSessionId,
              cause,
            }),
        ),
      ),
  );

  return ProviderAdapter.ProviderAdapter.of({
    instanceId: options.instanceId,
    driver: COPILOT_PROVIDER,
    getCapabilities: Effect.fn("CopilotAdapter.getCapabilities")(function () {
      return Effect.succeed(CopilotProviderCapabilities);
    }),
    planSelectionTransition: Effect.fn("CopilotAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession,
  });
});

export type CopilotAdapterDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost;
