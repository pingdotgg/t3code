import * as Path from "effect/Path";
import * as Option from "effect/Option";

import {
  AbsolutePath,
  Agent,
  type Event,
  Form,
  Location,
  Model,
  Permission,
  Provider,
  Session,
  SessionMessage,
  Skill,
  type OpenCodeEvent,
} from "@opencode/client/effect";
import * as Shell from "@opencode/schema/shell";
import { Mcp } from "@opencode/schema/mcp";
import { mcpServerVariableRecord } from "@t3tools/contracts/agentTools";
import {
  type MessageId,
  type PlanId,
  type RunId,
  type RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ChatAttachment,
} from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isOrchestrationV2WorkActive,
  parseGoalCommand,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2PlanStep,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  TOOL_STOPPED_AWAITING_APPROVAL,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as P from "effect/Predicate";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as OpenCode2Client from "./OpenCode2Client.ts";
import * as OpenCode2Server from "./OpenCode2Server.ts";
import * as PromptImages from "./promptImages.ts";
import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import { readableProviderErrorMessage } from "../providerErrorMessage.ts";
import { isServerFault } from "../requestFailure.ts";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { t3OrchestrationSystemPrompt } from "@t3tools/provider-core/server/orchestrationInstructions";
import {
  splitsSurrogatePair,
  userTextOfExpandedCitations,
} from "@t3tools/shared/assistantCitations";
import { matchSkillMentions } from "@t3tools/shared/composerInlineTokens";
import { HTML_RENDER_TOOL_NAME } from "@t3tools/shared/htmlRender";
import {
  htmlRenderFromToolItem,
  SEND_TO_USER_TOOL_NAME,
  sentMessageFromToolItem,
} from "@t3tools/shared/toolOutput";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { modelSelectionsEqual, trimMessageText } from "@t3tools/shared/model";
import { causeErrorTag } from "@t3tools/shared/observability";

import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@t3tools/provider-core/server/attachmentPrompt";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  backgroundWorkNotification,
  type BackgroundWorkReport,
} from "@t3tools/provider-core/server/notification";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  makeProviderFailure,
  makeProviderFailureTurnItem,
  makeProviderRetryTurnItem,
  PROVIDER_RETRY_BUDGET_MS,
} from "@t3tools/provider-core/server/failure";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { OPENCODE_PROVIDER, openCodePermissionRequestKind } from "../adapter.ts";
import {
  appNotesText,
  recordAppNotes,
  unseenAppNotes,
  type AppNotes,
  type DeliveredAppNotes,
} from "../appNotes.ts";
import {
  openCodeCodeModeHtmlRenders,
  openCodeCodeModeSentMessages,
  openCodeCommandFailed,
  openCodeToolTurnItem,
  stripOpenCodeReturnedSentMessage,
} from "../toolItems.ts";

const NativeGoal = Schema.NullOr(
  Schema.Struct({
    id: Schema.String,
    objective: Schema.NonEmptyString,
    status: Schema.Literals(["active", "paused", "complete"]),
    rounds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    reason: Schema.optional(Schema.String),
  }),
);
const decodeGoal = Schema.decodeUnknownEffect(NativeGoal);

const NativeTodoList = Schema.Struct({
  todos: Schema.Array(
    Schema.Struct({
      content: Schema.String,
      status: Schema.Literals(["pending", "in_progress", "completed", "cancelled"]),
    }),
  ),
});
const isNativeTodoList = Schema.is(NativeTodoList);

import { OpenCode2ProviderCapabilities } from "../capabilities.ts";

type EventOf<T extends OpenCodeEvent["type"]> = Extract<OpenCodeEvent, { readonly type: T }>;
type Tokens = EventOf<"session.step.ended">["data"]["tokens"];

interface TurnOwner {
  readonly appThread: OrchestrationV2AppThread;
  readonly threadId: OrchestrationV2AppThread["id"];
  readonly runId: RunId | null;
  readonly runOrdinal: number;
  readonly rootNodeId: ProviderAdapter.ProviderAdapterTurnInput["rootNodeId"];
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: Pick<ProviderAdapter.ProviderAdapterRuntimePolicy, "cwd">;
}

interface ActiveTurn {
  readonly input: TurnOwner;
  providerTurn: OrchestrationV2ProviderTurn;
  readonly texts: Map<string, OpenBlock>;
  /** Assistant messages a reconnect recovered whole; events still queued for them are stale. */
  readonly recoveredStreams: Set<string>;
  /** The last assistant text this turn completed. */
  answer: string | undefined;
  /** The completed text no tool has followed yet, which ends the turn unless a steer lands. */
  closingText: OpenBlock | undefined;
  readonly tools: Map<
    string,
    {
      readonly name: string;
      input: Record<string, unknown>;
      canBackground?: boolean;
      /** T3 asked OpenCode to move this call for a steer; the agent was waiting on it. */
      movedForSteer?: boolean;
    }
  >;
  readonly startedAt: Map<string, DateTime.Utc>;
  readonly ordinals: Map<string, number>;
  nextOrdinal: number;
  readonly usage: {
    input: number;
    cached: number;
    cacheWrite: number;
    output: number;
    reasoning: number;
  };
  // Steps OpenCode started; a step that ends without tokens leaves the total partial.
  startedSteps: number;
  // A reconnect dropped events, so steps may have ended unseen.
  missedEvents: boolean;
  steps: number;
  readonly models: Set<string>;
  reportedModel: string | undefined;
  lastStep: Tokens | undefined;
  before: string | null | undefined;
  compaction: { readonly nativeId: string; readonly startedAt: DateTime.Utc } | undefined;
  compactions: number;
  todoPlanId: PlanId | undefined;
  retry:
    | {
        readonly retry: OrchestrationV2ProviderRetry;
        readonly failure: OrchestrationV2ProviderFailure;
        readonly startedAt: DateTime.Utc;
        // Epoch ms after which a retry still without output fails the turn.
        readonly deadline: number;
      }
    | undefined;
  interrupted: boolean;
  interruptAttempts: number;
  interruptConfirmed: boolean;
  /** Never decreases, unlike `interruptAttempts`: a Stop that found nothing running still counts. */
  stopRequests: number;
  /** Set while a user's Stop ends this turn: the shells and scripts it already tried to stop. */
  stoppedJobs: Set<string> | undefined;
  /** Tools whose permission was still unanswered when Stop was pressed, so they never ran. */
  stoppedAwaitingApproval: Set<string> | undefined;
  unsent: boolean;
  /** `startTurn` is still sending the message, so an idle session may yet run it. */
  submitting: boolean;
  /** T3's own prompt. Messages delivered before it make the turn start earlier in history. */
  promptId: string | undefined;
  /** OpenCode queued `promptId`, so it runs even if its request is cut off. */
  promptQueued: boolean;
  /** Neither the prompt nor an earlier message of this turn is known to be in history yet. */
  awaitingFirstMessage: boolean;
  /** `ThreadState.starts` when a bare `/goal` began on an idle session. */
  goalShowStarts: number | undefined;
  readonly steers: Map<string, SteerAdmission>;
  readonly settledInbox: Set<string>;
  /** The session's `serverExits` when the turn or its latest run began. */
  serverExits: number;
  steerReconciliation: Fiber.Fiber<void> | undefined;
  // Reconnects replay finished tools, so each nested html_render / send_to_user takes its record only once.
  readonly takenPages: Set<string>;
  readonly takenSentMessages: Map<string, string | null>;
  heldEnd: (TurnTerminal & { readonly marker?: ExecutionMarker }) | undefined;
  awaitingStart: boolean;
  /** Prefixes tool IDs, which some models repeat in other turns, threads and subagents. */
  readonly scope: string;
  usedSubagents: boolean;
}

interface SubagentCall {
  readonly nativeId: string;
  readonly state: ThreadState;
  readonly turn: ActiveTurn;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  prompt: string;
  title: string | null;
  agent: string | undefined;
  model: string | null;
  background: boolean;
  /** The child's turn this call prompted or steered; unset until that turn starts. */
  run: number | undefined;
  /** That turn's last text once it ended, which OpenCode sends as the run's report. */
  answer: string | undefined;
  child: ThreadState | undefined;
  status: OrchestrationV2Subagent["status"];
  result: string | null;
  completedAt: DateTime.Utc | null;
  /** The user pressed Stop while this call was open. */
  stopped: boolean;
}

interface EndedShell {
  readonly status: "completed" | "failed" | "interrupted";
  readonly exit?: number;
  readonly directory: string;
  /** The report named no exit, so a later `shell.exited` can still correct the status. */
  readonly provisional?: true;
}

interface Wake {
  hasLaterBufferedWake?: boolean;
  readonly messageId: MessageId | undefined;
  readonly events: Array<OpenCode2Client.OpenCode2StreamEvent>;
  running: boolean;
  readonly reports: Array<BackgroundWorkReport>;
  readonly detail: string | null;
  dropped: boolean;
  readonly after: string | undefined;
  readonly first: string | undefined;
  readonly children: Set<string>;
  readonly awaited: Set<string>;
  readonly needsUserAction: Set<string>;
  readonly shellDirectories: Map<string, string>;
  /** Held shell launches whose end report arrived first; the report already cleared their status. */
  readonly ended: Map<string, EndedShell>;
}

interface OpenBlock {
  readonly block: { readonly assistantMessageID: string; readonly ordinal: number };
  readonly kind: "text" | "reasoning";
  readonly startedAt: DateTime.Utc;
  text: string;
  /** Who the block's node was last published for. A new call to a running child can move it. */
  publishedFor?: ThreadState["subagent"];
}

interface ThreadState {
  readonly sessionId: string;
  providerThread: OrchestrationV2ProviderThread;
  publishedBackgroundWork?: boolean;
  sessionScopedBackground?: boolean;
  readonly scriptJobs: Set<string>;
  /** Owning child session for any script job tracked on an ancestor after failed cancellation. */
  readonly scriptJobSessions: Map<string, string>;
  /** Exited shells of a subagent whose reports, which wake it, OpenCode has yet to queue. */
  readonly awaitedShellReports: Set<string>;
  /** Work that died with the server, on the root thread until the agent is told. */
  readonly lostTasks: Array<OrchestrationV2PendingBackgroundTask>;
  /** Present until a resume inventory succeeds. Reports received meanwhile outrank a stale list. */
  pendingScriptDiscovery?: Set<string>;
  readonly imageJobs: Map<
    string,
    {
      readonly turn: ActiveTurn;
      readonly toolId: string;
      readonly tool: { readonly name: string; input: Record<string, unknown> };
      previewed: boolean;
      readonly path: string;
      readonly model: string;
      status: "running" | "completed" | "error" | "cancelled";
    }
  >;
  /** OpenCode's id of the goal shown; undefined until this session reports one. */
  goalId: string | undefined;
  goalRevision: number;
  goalFresh: boolean;
  goalRefreshing: boolean;
  active: ActiveTurn | undefined;
  model: ModelRef | undefined;
  /** Locally ended but possibly live; consume its next execution end without settling a new turn. */
  unsettled: boolean;
  /** A late first start belongs to the failed prompt; only a subsequent start proves a lost end. */
  unsettledStarted: boolean;
  /** The last start read may be the locally ended run's own, so that run's end may still follow. */
  lateStart: boolean;
  /** Stopped after the stream was resubscribed: its end, and maybe its start, are still to be read. */
  stoppedEndAhead: boolean;
  /** User Stop set `stoppedEndAhead`, so launches seen before its end must also be stopped. */
  stopChildrenAhead: boolean;
  /** Incremented when User Stop runs while reconnecting; stop work this reconnect discovers. */
  stopDuringReconnect: number;
  /** App thread that issued the latest User Stop during reconnect; rechecked before stopping. */
  stopDuringReconnectOwner?: OrchestrationV2ProviderThread["appThreadId"];
  /** Execution starts seen; lets a check that awaited OpenCode notice a run that began meanwhile. */
  starts: number;
  /** Sends cut off before OpenCode queued them, by ID. True once it queued one after its turn ended. */
  readonly abortedSends: Map<string, boolean>;
  /** Where OpenCode runs the session. The agent can move it away from the thread's own cwd. */
  directory: string;
  /** The event stream was down and may have missed a move. */
  directoryInvalidation: symbol | undefined;
  agent: string;
  title: string | undefined;
  rules: ReadonlyArray<Rule> | undefined;
  policy: RulesPolicy;
  readonly grants: Array<Rule>;
  readonly calls: Map<string, SubagentCall>;
  /** When a stored thread was loaded; T3 does not track children created before it. */
  loadedAt?: DateTime.Utc;
  /** Those children's rows whose end is already being asked for. */
  readonly leftovers: Set<string>;
  subagent:
    | {
        call: SubagentCall;
        readonly appThread: OrchestrationV2AppThread;
        turns: number;
        prompt: string | undefined;
        queued: string | undefined;
      }
    | undefined;
  readonly wakes: Array<Wake>;
  readonly reports: Map<
    string,
    {
      readonly inboxId: string;
      readonly childId: string;
      readonly report: BackgroundWorkReport;
      readonly text: string;
    }
  >;
  readonly stoppedChildren: Set<string>;
  readonly strandedSteers: Set<string>;
  /** Prompts other clients queued while no T3 turn ran, shown once delivered; `leads` the next wake if no report preceded it. */
  readonly externalPrompts: Map<string, { readonly text: string; leads: boolean }>;
  mcp:
    | {
        readonly name: string;
        readonly directory: string;
        readonly credential: string;
        /** Undefined until OpenCode first lists it connected, false once its status changed since. */
        connected?: boolean;
        statusChanged?: Deferred.Deferred<void>;
        start?: { readonly fiber: Fiber.Fiber<boolean> };
      }
    | undefined;
  /** The user's MCP servers OpenCode may hold for this thread, kept until a removal succeeds. */
  userMcp: Array<{
    readonly name: string;
    readonly directory: string;
    start?: {
      readonly fiber: Fiber.Fiber<void>;
      /** Ends with the start, or before it when that takes too long. */
      readonly wait: Fiber.Fiber<unknown>;
    };
  }>;
  instructions: string | undefined;
  /** What this thread's native subagents are told, and the sessions that have it. */
  subagentInstructions: { readonly value: string; readonly sessions: Set<string> } | undefined;
  readonly deliveredAppNotes: DeliveredAppNotes;
}

type AskedRequest =
  | { readonly type: "permission"; readonly request: Permission.Request }
  | { readonly type: "form"; readonly form: NativeForm };

type TurnTerminal =
  | { readonly status: "completed" | "interrupted" }
  | { readonly status: "failed"; readonly failure: ReturnType<typeof makeProviderFailure> };

interface ExecutionMarker {
  readonly idleID: SessionMessage.ID;
  readonly seq?: Event.Seq;
}

interface SteerAdmission {
  readonly event: Extract<ProviderAdapter.ProviderAdapterEvent, { type: "steer.updated" }>;
  readonly admitted: Deferred.Deferred<void, ProviderAdapter.ProviderAdapterProtocolError>;
  status: "preparing" | "sent" | "accepted";
  /** The session's `serverExits` when it was sent. A new server never starts on an older steer. */
  serverExits: number;
  /** The MCP app notes sent with it. A retry repeats them, since OpenCode knows the steer by its ID. */
  appNotes: AppNotes | undefined;
}

type Rule = Permission.Rule;
type RulesPolicy = Pick<
  ProviderAdapter.ProviderAdapterRuntimePolicy,
  "runtimeMode" | "interactionMode" | "workspace"
>;
type NativeForm = EventOf<"form.created">["data"]["form"];

interface PendingRequest {
  readonly request: OrchestrationV2RuntimeRequest;
  readonly item: OrchestrationV2TurnItem;
  readonly node: OrchestrationV2ExecutionNode;
  readonly state: ThreadState;
  readonly turn: ActiveTurn;
  readonly sessionId: string;
  answering: boolean;
  readonly native:
    | {
        readonly type: "permission";
        readonly id: string;
        readonly action: string;
        readonly resources: ReadonlyArray<string>;
        readonly save: ReadonlyArray<string>;
        /** The tool that asked, in the turn that runs it; a subagent's request shows elsewhere. */
        readonly tool?: { readonly id: string; readonly turn: ActiveTurn } | undefined;
      }
    | { readonly type: "form"; readonly id: string; readonly form: NativeForm };
}

const rule = (action: string, effect: Rule["effect"]): Rule => ({ action, resource: "*", effect });

/** OpenCode names tools `<server>_<tool>` and models reject names over 64 chars; a short hashed
 * server name leaves room for the longest T3 tool name. */
export const t3McpServerName = Effect.fn("t3McpServerName")(function* (threadId: string) {
  const crypto = yield* Digest.Digest;
  const digest = yield* crypto
    .digest(Digest.sha256, new TextEncoder().encode(threadId))
    .pipe(Effect.orDie);
  return `t3-code-${Hex.encode(digest).slice(0, 16)}`;
});

/**
 * The user's servers are registered per directory like T3's own, so each
 * thread registers its own copies under `t3u-<thread digest>-<name>` (at most
 * 61 characters, under OpenCode's 64) and its rules allow only those.
 */
const userMcpServerPrefix = Effect.fn("userMcpServerPrefix")(function* (threadId: string) {
  const crypto = yield* Digest.Digest;
  const digest = yield* crypto
    .digest(Digest.sha256, new TextEncoder().encode(threadId))
    .pipe(Effect.orDie);
  return `t3u-${Hex.encode(digest).slice(0, 8)}`;
});

/**
 * The rules that keep T3's MCP servers to their own thread, after the mode's:
 * the last matching rule wins, so every thread's T3 server is denied and then
 * this thread's own is allowed again, in every mode. A subagent's session
 * inherits the thread's.
 */
const mcpRules = (
  mcpServerName: string | null,
  userMcpServers: ReadonlyArray<string>,
  staleUserMcpServers: ReadonlyArray<string>,
): ReadonlyArray<Rule> => [
  ...(mcpServerName === null
    ? []
    : [
        { action: "t3-code-*", resource: "*", effect: "deny" as const },
        { action: `${mcpServerName}_*`, resource: "*", effect: "allow" as const },
      ]),
  // Registrations are shared per directory, so another thread's user servers
  // are denied even when this thread has none of its own.
  ...(mcpServerName === null && userMcpServers.length === 0 && staleUserMcpServers.length === 0
    ? []
    : [rule("t3u-*", "deny")]),
  // Only the servers settings give the thread, so one T3 failed to remove stays denied. Names may
  // hold "_", so `docs_*` also matches `docs_wiki`'s tools: the longer pattern goes last and wins.
  ...[
    ...userMcpServers.map((name) => rule(`${name}_*`, "allow")),
    ...staleUserMcpServers.map((name) => rule(`${name}_*`, "deny")),
  ].toSorted((left, right) => left.action.length - right.action.length),
];

// Stored OpenCode code jobs also use the session permissions. Keep automation.list available.
const nativeSchedulerDenials = ["create", "update", "pause", "resume", "delete"].map((tool) =>
  rule(`automation_${tool}`, "deny"),
);

interface UserToolRules {
  /** OpenCode's `browser` tools need its desktop app, which a server T3 started never has. */
  readonly denyNativeBrowser: boolean;
  readonly denyNativeScheduler: boolean;
  /** Registered names of the thread's MCP servers. */
  readonly mcpServers: ReadonlyArray<string>;
  /** Registered names OpenCode may still hold that settings no longer give the thread. */
  readonly staleMcpServers: ReadonlyArray<string>;
  readonly disabledSkills: ReadonlyArray<string>;
}

const sessionRules = (
  policy: RulesPolicy,
  paths: ReadonlyArray<Rule>,
  grants: ReadonlyArray<Rule>,
  mcpServerName: string | null,
  userTools: UserToolRules,
): ReadonlyArray<Rule> => [
  ...(policy.runtimeMode === "full-access"
    ? [rule("*", "allow")]
    : [
        rule("shell", "ask"),
        rule("edit", policy.runtimeMode === "auto-accept-edits" ? "allow" : "ask"),
        rule("external_directory", "ask"),
        // The thread's other folders count as workspace; `edit` still decides whether writes ask.
        // A glob character in the path would allow sibling folders, so such a root keeps asking.
        ...(policy.workspace?.extraRoots ?? [])
          .filter((root) => !/[*?]/.test(root))
          .map((root): Rule => ({
            action: "external_directory",
            resource: `${root.replace(/\/$/, "")}/*`,
            effect: "allow",
          })),
      ]),
  ...grants,
  // Plan edits are re-allowed only for plan paths; free-tier sessions refuse denied shell/read.
  ...(policy.interactionMode === "plan" ? [rule("edit", "deny")] : []),
  ...paths,
  ...mcpRules(mcpServerName, userTools.mcpServers, userTools.staleMcpServers),
  ...(userTools.denyNativeBrowser ? [rule("browser", "deny")] : []),
  ...(userTools.denyNativeScheduler ? nativeSchedulerDenials : []),
  // Skills the user switched off follow every allow, including saved grants.
  ...userTools.disabledSkills.map((name): Rule => ({
    action: "skill",
    resource: name,
    effect: "deny",
  })),
];

const sameRules = (left: ReadonlyArray<Rule> | undefined, right: ReadonlyArray<Rule>) =>
  left?.length === right.length &&
  left.every(
    (entry, index) =>
      entry.action === right[index]?.action &&
      entry.resource === right[index]?.resource &&
      entry.effect === right[index]?.effect,
  );

// Rejection without a message stops the whole execution, meaning Cancel.
const DECLINED = "The user declined this request.";
const DISMISSED = "The user dismissed this question. Continue without an answer.";

// Steer before decline; otherwise the model sees only Unable to execute command and retries.
const declinedNote = (action: string, resources: ReadonlyArray<string>) =>
  `The user declined the ${action} request${resources.length === 0 ? "" : ` (${resources.join(", ")})`}. Do not retry it; continue without it or ask the user how to proceed.`;

const sessionGrantLabel = (action: string, save: ReadonlyArray<string>) =>
  save.every((pattern) => pattern === "*")
    ? `Allow every ${action} request this session`
    : `Allow ${save.join(", ")} this session`;

const text = (value: string | undefined, fallback: string) => value?.trim() || fallback;

const formQuestions = (
  form: NativeForm,
):
  | { readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion> }
  | { readonly unsupported: string } => {
  const questions: Array<OrchestrationV2UserInputQuestion> = [];
  for (const [index, field] of form.fields.entries()) {
    if (field.type === "external") return { unsupported: "a link to open" };
    if (field.type !== "string" && field.type !== "multiselect") {
      return { unsupported: `a ${field.type} value` };
    }
    if (field.hidden === true) return { unsupported: "a hidden field" };
    if ((field.when?.length ?? 0) > 0) return { unsupported: "a field that depends on another" };
    const header = text(field.title, `Question ${index + 1}`);
    const minItems = field.type === "multiselect" ? (field.minItems ?? 0) : 0;
    const maxItems = field.type === "multiselect" ? (field.maxItems ?? 0) : 0;
    const options = (field.options ?? []).map((option) => {
      const label = text(option.label, text(option.value, "Option"));
      return { label, description: text(option.description, label), value: option.value };
    });
    questions.push({
      id: field.key,
      header,
      question: text(field.description, header),
      options,
      multiSelect: field.type === "multiselect",
      allowCustomAnswer: field.custom === true || options.length === 0,
      ...(field.required === true || minItems > 0 ? { required: true } : {}),
      ...(minItems > 1 ? { minSelections: minItems } : {}),
      ...(maxItems > 0 && maxItems < options.length ? { maxSelections: maxItems } : {}),
    });
  }
  return { questions };
};

const formAnswer = (form: NativeForm, answers: Readonly<Record<string, unknown>>) => {
  const answer: Record<string, string | ReadonlyArray<string>> = {};
  for (const field of form.fields) {
    const raw = answers[field.key];
    const options =
      field.type === "string" || field.type === "multiselect" ? (field.options ?? []) : [];
    // A blank string is a skipped field unless the form offers it as an option.
    const values = (Array.isArray(raw) ? raw : [raw]).filter(
      (value): value is string =>
        typeof value === "string" &&
        (value.trim().length > 0 || options.some((option) => option.value === value)),
    );
    // An explicit empty list answers an optional multiselect with "none".
    if (field.type === "multiselect" && (Array.isArray(raw) || values.length > 0)) {
      answer[field.key] = values;
    } else if (values.length > 0) {
      answer[field.key] = values.join(", ");
    }
  }
  return answer;
};

const approves = (decision: ProviderApprovalDecision) =>
  decision === "accept" || decision === "acceptForSession" || decision === "acceptAlways";

const permissionGone = {
  PermissionNotFoundError: () => Effect.void,
  SessionNotFoundError: () => Effect.void,
};
const formGone = {
  FormNotFoundError: () => Effect.void,
  FormAlreadySettledError: () => Effect.void,
  SessionNotFoundError: () => Effect.void,
};

const agentPaths = (rules: ReadonlyArray<Rule>) =>
  rules.filter(
    (entry) =>
      entry.effect === "allow" &&
      entry.resource !== "*" &&
      (entry.action === "edit" || entry.action === "external_directory"),
  );

const ref = (nativeId: string, strength: "strong" | "weak" = "strong") => ({
  driver: OPENCODE_PROVIDER,
  nativeId,
  strength,
});

const sessionIdOf = (providerThread: OrchestrationV2ProviderThread) => {
  const nativeId = providerThread.nativeThreadRef?.nativeId;
  return nativeId === undefined || nativeId === null
    ? Effect.fail(
        new ProviderAdapter.ProviderAdapterProtocolError({
          driver: OPENCODE_PROVIDER,
          detail: `Provider thread ${providerThread.id} has no OpenCode session`,
        }),
      )
    : Effect.succeed(nativeId);
};

const textOf = (content: ReadonlyArray<{ readonly type: string; readonly text?: string }>) =>
  content.flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n");

const stringField = (record: unknown, key: string) => {
  const value =
    typeof record === "object" && record !== null && key in record
      ? Reflect.get(record, key)
      : undefined;
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
};

const reportOutcome = (state: string | undefined) =>
  state === "completed"
    ? ("completed" as const)
    : state === "error"
      ? ("failed" as const)
      : state === "cancelled"
        ? ("cancelled" as const)
        : ("unknown" as const);

const endedShellStatus = (shell: {
  readonly status: string;
  readonly exit?: number | undefined;
}): EndedShell["status"] =>
  shell.status === "killed" ? "interrupted" : shell.exit === 0 ? "completed" : "failed";

const endedShell = (
  info: { readonly status: string; readonly exit?: number | undefined },
  directory: string,
): EndedShell => ({
  directory,
  status: endedShellStatus(info),
  ...(info.exit === undefined ? {} : { exit: info.exit }),
});

/** How a shell's completion report says it ended. */
const reportedShellEnd = (
  metadata: Readonly<Record<string, unknown>> | undefined,
  directory: string,
): EndedShell => {
  const outcome = reportOutcome(stringField(metadata, "state"));
  const exit = metadata?.["exit"];
  // OpenCode reports a nonzero exit, a signal and a timeout as "completed".
  const status =
    outcome === "cancelled"
      ? "interrupted"
      : outcome === "failed" ||
          openCodeCommandFailed("shell", metadata) ||
          stringField(metadata, "signal") !== undefined
        ? "failed"
        : "completed";
  return {
    directory,
    status,
    ...(typeof exit === "number" ? { exit } : {}),
    ...(status === "completed" && typeof exit !== "number" ? { provisional: true } : {}),
  };
};

/** A shell tool result that only acknowledges the launch names a shell but no end. */
const launchedShellId = (metadata: unknown) => {
  const result = metadata as Readonly<Record<string, unknown>> | undefined;
  return result?.["exit"] === undefined &&
    result?.["signal"] === undefined &&
    result?.["timeout"] !== true
    ? stringField(result, "shellID")
    : undefined;
};

const subagentOutput = (text: string) =>
  /^<subagent\b[^>]*>\n?([\s\S]*?)\n?<\/subagent>$/.exec(text.trim())?.[1] ?? text;

const isContinuation = (turnInput: ProviderAdapter.ProviderAdapterTurnInput) =>
  turnInput.message.createdBy === "agent" && turnInput.message.creationSource === "provider";

const wakeTurnId = (sessionId: string, attemptId: string) => `${sessionId}:wake:${attemptId}`;
const isWakeTurn = (turn: OrchestrationV2ProviderTurn) =>
  turn.nativeTurnRef?.nativeId?.includes(":wake:") === true;

const GOAL_SHOW = "goal-show:";
const isGoalShowTurn = (turn: OrchestrationV2ProviderTurn) =>
  turn.nativeTurnRef?.nativeId?.startsWith(GOAL_SHOW) === true;

// OpenCode's claude-agent reports a spent Claude plan as provider.unknown with Claude's own text.
const claudeUsageLimit = (message: string | undefined) =>
  message !== undefined && /^You've hit your [^\n·]*\blimit\b/.test(message)
    ? { resetAt: /\bResets at (\d{4}-\d\d-\d\dT[\d:.]+Z)\.?\s*$/.exec(message)?.[1] ?? null }
    : undefined;

// OpenCode types an empty balance as provider.quota too, but it answers
// that with HTTP 402 and it never resets. Usage windows and budgets are 429.
const isUsageLimit = (error: {
  readonly type: string;
  readonly status?: number | undefined;
  readonly message: string;
  readonly response?: { readonly body?: string | undefined } | undefined;
}) =>
  (error.type === "provider.quota" && error.status !== 402) ||
  (error.type === "provider.rate-limit" && !isServerFault(error.response?.body)) ||
  claudeUsageLimit(error.message) !== undefined;

// ChatGPT-backed OpenAI models put the usage-limit reset in the 429 body as Unix seconds.
const decodeUsageLimitBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ resets_at: Schema.Finite }) })),
);
const usageLimitResetAt = (body: string | undefined) =>
  decodeUsageLimitBody(body).pipe(
    Option.flatMap(({ error }) => DateTime.make(error.resets_at * 1000)),
    Option.map(DateTime.formatIso),
    Option.getOrNull,
  );

const executionFailure = (error: EventOf<"session.execution.failed">["data"]["error"]) =>
  makeProviderFailure({
    message: readableProviderErrorMessage(error.message, error.status, error.response?.body),
    code: error.type,
    class: isUsageLimit(error) ? "usage_limit" : "provider_error",
    resetAt: claudeUsageLimit(error.message)?.resetAt ?? usageLimitResetAt(error.response?.body),
  });

const INTERRUPT_TIMEOUT = 10_000;
const INSTRUCTIONS_KEY = "t3-code";
const RECONNECT_ATTEMPTS = 5;
const RECONNECT_DELAY = Duration.seconds(2);
/** OpenCode starts the run after a failed one at once; this only spares that case the check. */
const NEXT_RUN_GRACE = "100 millis";
const RECONCILE_TIMEOUT = "15 seconds";
const RECONNECT_WAIT = "30 seconds";
const MAX_REOPEN_DELAY = Duration.seconds(15);
const RECOVERY_BACKOFF = Schedule.exponential(RECONNECT_DELAY).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);
const TRANSIENT_HTTP_STATUSES: ReadonlySet<number> = new Set([408, 425, 429]);
// A live owned server is retried until it answers; these failures repeat however long it waits.
const isPermanentRecoveryError = (error: unknown) => {
  if (Schema.isSchemaError(error)) return true;
  if (
    P.isTagged(error, "UnauthorizedError") ||
    P.isTagged(error, "InvalidRequestError") ||
    P.isTagged(error, "InvalidCursorError")
  ) {
    return true;
  }
  const http = OpenCode2Server.httpFailureOf(error);
  if (http !== undefined) {
    const status = http.response?.status;
    return (
      status !== undefined && status >= 400 && status < 500 && !TRANSIENT_HTTP_STATUSES.has(status)
    );
  }
  // ClientError also wraps an SSE retry request, which clears.
  return (
    P.isTagged(error, "ClientError") &&
    P.hasProperty(error, "cause") &&
    Schema.isSchemaError(error.cause)
  );
};
const OWNED_RECOVERY_RETRY = {
  schedule: RECOVERY_BACKOFF,
  while: (error: unknown) => !isPermanentRecoveryError(error),
};
// Retries an owned server's request until it answers or the process exits.
const whileAlive = <A, E, R>(
  processExit: Effect.Effect<unknown> | undefined,
  effect: Effect.Effect<A, E, R>,
) =>
  processExit === undefined
    ? effect
    : effect.pipe(
        // oxlint-disable-next-line t3code/no-unbounded-retry -- the race with processExit below ends it
        Effect.retry(OWNED_RECOVERY_RETRY),
        Effect.raceFirst(
          processExit.pipe(Effect.andThen(Effect.fail(new OpenCode2ServerExitedError()))),
        ),
      );
class OpenCode2ServerExitedError extends Schema.TaggedError<OpenCode2ServerExitedError>()(
  "OpenCode2ServerExitedError",
  {},
) {}
const LOST_BACKGROUND =
  "T3 Code lost its connection to OpenCode while this subagent ran, so its result is not shown.";
const INVENTORY_TIMEOUT = "5 seconds";
const SHELL_REPORT_TIMEOUT = "10 seconds";
const MODEL_DISCOVERY_WINDOW_MS = 20_000;
const MCP_TOOL_RELOAD_SETTLE = "250 millis";
const ACTIVE_CHECK_TIMEOUT = "5 seconds";
// Other failures may still have admitted the prompt.
const CLEAR_PROMPT_REJECTIONS: ReadonlySet<string> = new Set([
  "InvalidRequestError",
  "ConflictError",
  "UnauthorizedError",
  "CommandNotFoundError",
  "SkillNotFoundError",
]);

export const OPENCODE_2_STILL_STOPPING =
  "OpenCode is still stopping the previous turn. Send the message again in a moment.";
const STOPPING_RUN_TIMEOUT = "4 seconds";
const STOPPED_RUN_CHECK_TIMEOUT = "1 second";
const REQUEST_REPLY_TIMEOUT = "10 seconds";
const RETRY_WATCH_SLICE_MS = 60_000;
const HOST_SLEEP_TOLERANCE_MS = 10_000;

const deliver = <E>(answer: Effect.Effect<void, E>) =>
  answer.pipe(
    Effect.retry({ times: 1 }),
    Effect.timeout(REQUEST_REPLY_TIMEOUT),
    Effect.exit,
    Effect.map(Exit.isSuccess),
  );

type ModelRef = ReturnType<typeof Model.Ref.make>;

// msg_ IDs cannot cross sessions; include session identity because T3 IDs repeat across environments.
// Pre-acknowledgement IDs also establish fork/rollback boundaries.
// A restored T3 database repeats attempt IDs, and OpenCode runs nothing for an ID it already holds,
// so the ID also carries the time the turn was sent.
const turnPromptId = (sessionId: string, attemptId: string, sentAt: DateTime.Utc) =>
  SessionMessage.ID.make(`msg_t3_turn_${sessionId}:${attemptId}:${DateTime.toEpochMillis(sentAt)}`);
const steerPromptId = (sessionId: string, messageId: string) =>
  SessionMessage.ID.make(`msg_t3_steer_${sessionId}:${messageId}`);
const isOwnPrompt = (inboxId: string) => inboxId.startsWith("msg_t3_");

const promptOf = (turn: OrchestrationV2ProviderTurn) => {
  const nativeId = turn.nativeTurnRef?.nativeId;
  return nativeId?.startsWith("msg_") === true ? nativeId : undefined;
};

// A dropped prompt left nothing in history, but its turn may have joined a wake or a steer.
const isAbsentFromHistory = (turn: OrchestrationV2ProviderTurn) =>
  turn.promptDropped === true && promptOf(turn)?.startsWith("msg_t3_turn_") !== false;

const COMMAND_CURSOR = "command-cursor:";
const BUFFERED_WAKE = "buffered-wake:";

const isProviderAdapterError = Schema.is(ProviderAdapter.ProviderAdapterError);

// A saved or inherited variant the catalog model does not list makes OpenCode reject the turn.
const modelRef = (
  selection: ProviderAdapter.ProviderAdapterTurnInput["modelSelection"],
  listedVariants: ReadonlySet<string> | undefined,
) => {
  const parsed = OpenCodeRuntime.parseOpenCodeModelSlug(selection.model);
  if (parsed === null) return undefined;
  const selected = OpenCodeRuntime.openCodeVariant(selection);
  const variant =
    selected === undefined || listedVariants === undefined || listedVariants.has(selected)
      ? selected
      : undefined;
  return Model.Ref.make({
    providerID: Provider.ID.make(parsed.providerID),
    id: Model.ID.make(parsed.modelID),
    ...(variant === undefined ? {} : { variant: Model.VariantID.make(variant) }),
  });
};
const malformedModel = (model: string) =>
  `OpenCode model '${model}' must use provider/model format`;
// OpenCode 2 reports a session created without a variant as variant "default".
const sameModel = (left: ModelRef, right: ModelRef | undefined) =>
  left.providerID === right?.providerID &&
  left.id === right?.id &&
  (left.variant ?? "default") === (right?.variant ?? "default");

const agentFor = (input: ProviderAdapter.ProviderAdapterTurnInput) =>
  input.runtimePolicy.interactionMode === "plan" ? "plan" : "build";

const commandOf = (text: string) => {
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return match === null ? undefined : { name: match[1]!, text: match[2] ?? "" };
};

const skillMentions = (text: string) => [
  ...new Set(matchSkillMentions(text).map((match) => match.name)),
];

const turnTokenUsage = (turn: ActiveTurn, status: OrchestrationV2ProviderTurn["status"]) => {
  // A step whose start was missed, in a reconnect gap or as an unreadable event, ran on an unreported model.
  const models =
    turn.models.size === 0 || turn.missedEvents || turn.steps > turn.startedSteps
      ? {}
      : { models: [...turn.models] };
  return turn.steps === 0
    ? {
        usageScope: "main_agent" as const,
        usageStatus: "unavailable" as const,
        hasSubagents: turn.usedSubagents,
        ...models,
      }
    : {
        ...models,
        usageScope: "main_agent" as const,
        usageStatus:
          status === "completed" && !turn.missedEvents && turn.steps >= turn.startedSteps
            ? ("complete" as const)
            : ("partial" as const),
        inputTokens: turn.usage.input,
        cachedInputTokens: turn.usage.cached,
        cacheCreationTokens: turn.usage.cacheWrite,
        outputTokens: turn.usage.output,
        reasoningTokens: turn.usage.reasoning,
        hasSubagents: turn.usedSubagents,
      };
};

const stepTokenUsage = (step: Tokens, maxTokens: number | undefined, updatedAt: DateTime.Utc) => ({
  usedTokens: step.input + step.cache.read + step.cache.write + step.output,
  maxTokens: maxTokens ?? null,
  inputTokens: step.input + step.cache.read + step.cache.write,
  cachedInputTokens: step.cache.read,
  outputTokens: step.output,
  reasoningOutputTokens: step.reasoning,
  updatedAt: DateTime.formatIso(updatedAt),
});

export const make = Effect.fn("OpenCode2Adapter.make")(function* (instanceId: ProviderInstanceId) {
  const server = yield* OpenCode2Server.OpenCode2Server;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const host = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const fileSystem = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  // Compared on disk: OpenCode repeats the folder as the model wrote it, through links or in another case.
  const isAttachmentsFolder = (pattern: string) =>
    Effect.zipWith(
      fileSystem.stat(pattern.replace(/\*+$/, "")),
      fileSystem.stat(host.paths.attachmentsDir),
      (asked, own) =>
        asked.dev === own.dev && Option.getOrNull(asked.ino) === Option.getOrNull(own.ino),
    ).pipe(Effect.orElseSucceed(() => false));
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const crypto = yield* Digest.Digest;
  const driver = OPENCODE_PROVIDER;
  let nativeGoalSupport: boolean | undefined;
  /** Shared by this server's provider sessions: when each stored thread was last loaded. */
  const latestLoads = new Map<string, DateTime.Utc>();
  /** Approvals of left-behind children that have had their decline note, so a repeat sends none. */
  const declineNotes = new Set<string>();
  const mcpServerNameFor = (threadId: string) =>
    t3McpServerName(threadId).pipe(Effect.provideService(Digest.Digest, crypto));
  const userMcpPrefixFor = (threadId: string) =>
    userMcpServerPrefix(threadId).pipe(Effect.provideService(Digest.Digest, crypto));

  const borrow = Effect.gen(function* () {
    const lent = yield* Deferred.make<
      OpenCode2Server.OpenCode2Connection,
      OpenCodeRuntime.OpenCodeRuntimeError
    >();
    yield* server
      .withConnection((connection) =>
        Deferred.succeed(lent, connection).pipe(Effect.andThen(Effect.never)),
      )
      .pipe(
        Effect.catchCause((cause) => Deferred.failCause(lent, cause)),
        Effect.forkScoped,
      );
    return yield* Deferred.await(lent);
  });

  const openSession = Effect.fn("OpenCode2Adapter.openSession")(function* (
    input: Parameters<ProviderAdapter.ProviderAdapter["Service"]["openSession"]>[0],
    initial: {
      readonly connection: OpenCode2Server.OpenCode2Connection;
      readonly scope: Scope.Closeable;
    },
  ) {
    let connection = initial.connection;
    let serverExits = 0;
    const supportsNativeGoals = () => compareSemverVersions(connection.version, "2.2.5") >= 0;
    nativeGoalSupport = supportsNativeGoals();
    const goalHoldsTurn = (state: ThreadState) =>
      supportsNativeGoals() &&
      (state.goalRefreshing || (state.goalFresh && state.providerThread.goal?.status === "active"));
    const shouldHoldTurn = (state: ThreadState, turn: ActiveTurn) => {
      // A lost submission reply can still be followed by a receipt, but must not block turn end.
      for (const id of turn.steers.keys()) {
        if (!state.strandedSteers.has(id)) return true;
      }
      return goalHoldsTurn(state);
    };
    // A steer the current server has or will get starts a run that reads the older ones too.
    const awaitsNewSteer = (state: ThreadState, turn: ActiveTurn) => {
      for (const [id, steer] of turn.steers) {
        if (state.strandedSteers.has(id)) continue;
        if (steer.status === "preparing" || steer.serverExits === serverExits) return true;
      }
      return false;
    };
    // OpenCode starts another run after a failed one only for a steer this server had accepted.
    const shouldHoldEnd = (state: ThreadState, turn: ActiveTurn, end: TurnTerminal) =>
      end.status === "failed"
        ? !turn.interrupted &&
          [...turn.steers.values()].some(
            (steer) => steer.status === "accepted" && steer.serverExits === serverExits,
          )
        : shouldHoldTurn(state, turn);
    let client = connection.client;
    const sessionScope = yield* Effect.scope;
    const platform = yield* HostProcess.Platform;
    const directoryKey = (directory: string) => {
      const normalized =
        platform === "win32" ? directory.replaceAll("\\", "/").toLowerCase() : directory;
      const trimmed = normalized.replace(/\/+$/, "");
      return trimmed.length === 0 ? "/" : trimmed;
    };
    // Project config changes model limits; key by directory because this runtime serves all instance threads.
    const contextWindows = new Map<string, Map<string, number>>();
    const modelVariants = new Map<string, Map<string, ReadonlySet<string>>>();
    const directoryOf = (cwd: string | null | undefined) => cwd ?? host.paths.cwd;
    const windowOf = (cwd: string | null | undefined, model: string) =>
      contextWindows.get(directoryKey(directoryOf(cwd)))?.get(model);
    const listedModelRef = (selection: ModelSelection, cwd: string | null | undefined) =>
      modelRef(selection, modelVariants.get(directoryKey(directoryOf(cwd)))?.get(selection.model));
    const now = yield* DateTime.now;
    let session: OrchestrationV2ProviderSession = {
      id: input.providerSessionId,
      driver,
      providerInstanceId: instanceId,
      status: "ready",
      cwd: input.runtimePolicy.cwd ?? host.paths.cwd,
      model: input.modelSelection.model,
      capabilities: {
        ...OpenCode2ProviderCapabilities,
        turns: {
          ...OpenCode2ProviderCapabilities.turns,
          supportsNativeGoals: supportsNativeGoals(),
        },
      },
      createdAt: now,
      updatedAt: now,
      lastError: null,
    };
    const modelDirectories = new Map<string, string>([[directoryKey(session.cwd), session.cwd]]);
    const modelRefreshes = new Map<string, Deferred.Deferred<void>>();
    const modelStale = new Set<string>();
    // Folders listed by the current server process.
    const listedDirectories = new Set<string>();
    let modelsListed = Deferred.makeUnsafe<void>();
    // Until then a folder may still list only startup models; later, a missing model is really missing.
    const discoveryEnds = new Map<string, number>();
    const runModelRefresh = Effect.fnUntraced(function* (
      key: string,
      directory: string,
      done: Deferred.Deferred<void>,
    ) {
      // A model.updated during a list means the reply may predate discovery; list again.
      while (true) {
        modelStale.delete(key);
        const currentClient = client;
        yield* currentClient.model.list({ location: { directory } }).pipe(
          Effect.timeout("5 seconds"),
          Effect.tap((models) =>
            Effect.sync(() => {
              // Cold servers answer with an empty startup snapshot; keep it uncached.
              if (client !== currentClient || models.data.length === 0) return;
              const windows = new Map<string, number>();
              const variants = new Map<string, ReadonlySet<string>>();
              for (const model of models.data) {
                const slug = `${model.providerID}/${model.id}`;
                windows.set(slug, model.limit.input ?? model.limit.context);
                variants.set(slug, new Set(model.variants.map((variant) => variant.id)));
              }
              contextWindows.set(key, windows);
              modelVariants.set(key, variants);
              listedDirectories.add(key);
              const listed = modelsListed;
              modelsListed = Deferred.makeUnsafe<void>();
              Deferred.doneUnsafe(listed, Effect.void);
            }),
          ),
          Effect.ignore({ log: true }),
        );
        // Retire in the same step as the stale check so a later model.updated starts a new list.
        if (!modelStale.has(key)) {
          if (modelRefreshes.get(key) === done) modelRefreshes.delete(key);
          return;
        }
      }
    });
    const startModelRefresh = (directory: string, markStaleIfInFlight = false) =>
      Effect.clockWith((clock) => {
        const key = directoryKey(directory);
        if (!modelDirectories.has(key)) modelDirectories.set(key, directory);
        if (!discoveryEnds.has(key)) {
          discoveryEnds.set(key, clock.currentTimeMillisUnsafe() + MODEL_DISCOVERY_WINDOW_MS);
        }
        const inFlight = modelRefreshes.get(key);
        if (inFlight !== undefined) {
          if (markStaleIfInFlight) modelStale.add(key);
          return Effect.succeed(inFlight);
        }
        const done = Deferred.makeUnsafe<void>();
        modelRefreshes.set(key, done);
        return runModelRefresh(key, directory, done).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (modelRefreshes.get(key) !== done) return;
              modelStale.delete(key);
              modelRefreshes.delete(key);
            }).pipe(Effect.andThen(Deferred.succeed(done, undefined))),
          ),
          Effect.forkIn(sessionScope),
          Effect.as(done),
        );
      });
    const readModels = (directory: string) =>
      startModelRefresh(directory).pipe(Effect.flatMap(Deferred.await));
    const readModelsOnce = (cwd: string | null | undefined) => {
      const directory = directoryOf(cwd);
      return (contextWindows.get(directoryKey(directory))?.size ?? 0) > 0
        ? Effect.void
        : readModels(directory);
    };
    // OpenCode fails a prompt whose model it has not discovered yet, and no event marks the end of
    // discovery, so only the model being listed proves the prompt can run.
    const awaitListedModel = Effect.fnUntraced(function* (directory: string, model: string) {
      const key = directoryKey(directory);
      const ready = () => listedDirectories.has(key) && modelVariants.get(key)?.has(model) === true;
      if (ready()) return;
      const now = yield* Clock.currentTimeMillis;
      const remaining = (discoveryEnds.get(key) ?? now + MODEL_DISCOVERY_WINDOW_MS) - now;
      if (remaining <= 0) return;
      yield* Effect.gen(function* () {
        if (!listedDirectories.has(key)) yield* readModels(directory);
        while (!ready()) {
          // Each model.updated lists again; the timed read covers an event that was missed.
          yield* Deferred.await(modelsListed).pipe(
            Effect.timeoutOrElse({ duration: "1 second", orElse: () => readModels(directory) }),
          );
        }
      }).pipe(Effect.timeoutOption(remaining));
    });
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent, Cause.Done>();
    const threads = new Map<string, ThreadState>();
    type McpTarget = { readonly name: string; readonly directory: string };
    const mcpKey = (mcp: McpTarget) => `${mcp.directory}\0${mcp.name}`;
    // Native sessions of one app thread share its servers in a directory, as after a fresh context.
    const mcpUsers = new Map<string, Set<ThreadState>>();
    const claimMcp = (state: ThreadState, mcp: McpTarget) => {
      const users = mcpUsers.get(mcpKey(mcp));
      if (users === undefined) mcpUsers.set(mcpKey(mcp), new Set([state]));
      else users.add(state);
    };
    /** True when no other loaded session uses the server. */
    const releaseMcp = (state: ThreadState, mcp: McpTarget) => {
      const users = mcpUsers.get(mcpKey(mcp));
      users?.delete(state);
      if (users?.size === 0) mcpUsers.delete(mcpKey(mcp));
      return !mcpUsers.has(mcpKey(mcp));
    };
    const childOwners = new Map<string, ThreadState>();
    const announced = new Map<string, EventOf<"session.created">["data"]>();
    const strays = new Map<string, ThreadState>();
    /** Stopped untracked strays remembered briefly so late child/shell events after `strays.delete` still stop. */
    const retiredStrays = new Map<string, ThreadState>();
    /** Unknown stopped children whose Code Mode script inventory failed transiently; retried with a bound. */
    const pendingChildScripts = new Map<
      string,
      {
        readonly root: ThreadState;
        readonly caller: ThreadState;
        readonly owner: OrchestrationV2ProviderThread["appThreadId"];
      }
    >();
    const activeStrayCaller = (sessionId: string): ThreadState | undefined => {
      const stray = strays.get(sessionId);
      if (stray !== undefined) return stray;
      if (threads.has(sessionId)) return undefined;
      const retired = retiredStrays.get(sessionId);
      return retired !== undefined && threads.get(retired.sessionId) === retired
        ? retired
        : undefined;
    };
    const busy = new Set<string>();
    const commandStarts = new Map<string, Deferred.Deferred<void>>();
    const pending = new Map<RuntimeRequestId, PendingRequest>();
    const lock = yield* Semaphore.make(1);
    const clearing = new Map<string, Deferred.Deferred<void>>();
    const stagedReverts = new Set<string>();
    const sessionGates = yield* KeyedLock.make<string>();
    const exclusive =
      (providerThread: OrchestrationV2ProviderThread) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) => {
        const sessionId = providerThread.nativeThreadRef?.nativeId;
        if (sessionId == null) return effect;
        return sessionGates.withLock(sessionId, effect);
      };
    const emit = (event: ProviderAdapter.ProviderAdapterEvent) =>
      Queue.offer(events, event).pipe(Effect.asVoid);
    // Only an accepted steer can be read by the step that backgrounding releases.
    const backgroundForSteers = Effect.fnUntraced(function* (state: ThreadState, turn: ActiveTurn) {
      const movable = [...turn.tools.values()].filter((tool) => tool.canBackground);
      if (
        state.active !== turn ||
        turn.interrupted ||
        ![...turn.steers.values()].some((steer) => steer.status === "accepted") ||
        movable.length === 0
      )
        return;
      for (const tool of movable) tool.movedForSteer = true;
      yield* client.session
        .background({ sessionID: Session.ID.make(state.sessionId) })
        .pipe(
          Effect.timeout(REQUEST_REPLY_TIMEOUT),
          Effect.ignore({ log: true }),
          Effect.forkIn(sessionScope, { startImmediately: true }),
        );
    });
    const ownerOf = (sessionId: string) => childOwners.get(sessionId) ?? threads.get(sessionId);
    // Another thread can import a deleted thread's session before or while that deletion stops it.
    // Call this right before each stop or unload, with no wait in between.
    const ownedBy = (sessionId: string, owner: OrchestrationV2ProviderThread["appThreadId"]) =>
      threads.get(sessionId)?.providerThread.appThreadId === owner;
    const markUnsettled = (
      state: ThreadState,
      stoppedEndAhead = false,
      stopChildrenAhead = false,
    ) => {
      state.unsettled = true;
      state.stoppedEndAhead = stoppedEndAhead;
      state.stopChildrenAhead = stoppedEndAhead && stopChildrenAhead;
      state.unsettledStarted = busy.has(state.sessionId);
    };
    const clearUnsettled = (state: ThreadState) => {
      state.unsettled = false;
      state.stoppedEndAhead = false;
      state.stopChildrenAhead = false;
    };

    const newThreadState = (
      sessionId: string,
      providerThread: OrchestrationV2ProviderThread,
      directory: string,
      subagent: ThreadState["subagent"],
    ): ThreadState => ({
      sessionId,
      providerThread,
      scriptJobs: new Set(),
      scriptJobSessions: new Map(),
      awaitedShellReports: new Set(),
      lostTasks: [],
      imageJobs: new Map(),
      goalId: undefined,
      goalRevision: 0,
      goalFresh: false,
      goalRefreshing: false,
      active: undefined,
      model: undefined,
      unsettled: false,
      unsettledStarted: false,
      lateStart: false,
      stoppedEndAhead: false,
      stopChildrenAhead: false,
      stopDuringReconnect: 0,
      starts: 0,
      abortedSends: new Map(),
      directory,
      directoryInvalidation: undefined,
      agent: "build",
      title: undefined,
      rules: undefined,
      policy: input.runtimePolicy,
      grants: [],
      calls: new Map(),
      subagent,
      wakes: [],
      reports: new Map(),
      leftovers: new Set(),
      stoppedChildren: new Set(),
      strandedSteers: new Set(),
      externalPrompts: new Map(),
      mcp: undefined,
      userMcp: [],
      instructions: undefined,
      subagentInstructions: undefined,
      deliveredAppNotes: new Map(),
    });

    const rootOf = (state: ThreadState): ThreadState => {
      let current = state;
      while (current.subagent !== undefined) current = current.subagent.call.state;
      return current;
    };

    const sessionsOf = (thread: ThreadState): ReadonlyArray<ThreadState> => [
      thread,
      ...[...threads.values()].filter((state) => {
        for (let above = state.subagent?.call.state; above; above = above.subagent?.call.state) {
          if (above === thread) return true;
        }
        return false;
      }),
    ];

    const runningCalls = (thread: ThreadState): ReadonlyArray<SubagentCall> =>
      sessionsOf(thread).flatMap((state) => [...state.calls.values()]);

    /**
     * The calls a subagent session answers for: the one that launched it and
     * the ones that joined it while it ran.
     */
    const callsAttachedTo = (child: ThreadState): ReadonlyArray<SubagentCall> => {
      const parent = child.subagent?.call.state;
      if (parent === undefined) return [];
      return [...parent.calls.values()].filter((candidate) => candidate.child === child);
    };

    const callsAbove = (sessionId: string) => {
      const calls: Array<SubagentCall> = [];
      let current = threads.get(sessionId);
      while (current?.subagent !== undefined) {
        calls.push(current.subagent.call);
        current = current.subagent.call.state;
      }
      return calls;
    };

    const requestTurn = (sessionId: string) => {
      const state = ownerOf(sessionId);
      if (state === undefined) return undefined;
      const calls = callsAbove(sessionId);
      const background = calls.filter((call) => call.background);
      if (background.length > 0) {
        // A background subagent outlives the one that launched it, so the root's turn takes its requests.
        return background.some((call) => isOrchestrationV2WorkActive(call.status))
          ? { state, turn: calls.at(-1)!.turn }
          : undefined;
      }
      return state.active === undefined ? undefined : { state, turn: state.active };
    };

    const shellInfo = new Map<string, Shell.Info & { readonly directory?: string | undefined }>();
    /** Shells whose completion report arrived before `session.tool.success`. */
    const endedShells = new Map<string, EndedShell>();
    const shells = new Map<
      string,
      {
        state: ThreadState;
        /** OpenCode finds a shell only where it started, even after its session moves. */
        directory: string;
        directoryUnconfirmed?: boolean;
        /** Its server exited. Stays set until a lookup answers, which can take several reconnects. */
        serverExited?: boolean;
        turn?: ActiveTurn;
        toolId?: string;
        tool?: { name: string; input: Record<string, unknown> };
        command: string;
        running: boolean;
        awaited?: boolean;
        needsUserAction?: boolean;
        stopping?: boolean;
        output: string;
        cursor: number;
        startedAt?: DateTime.Utc;
        recoveredRunId?: RunId | null;
        published?: boolean;
        outputPublished?: boolean;
        /** Found before history named the call that launched it, so it has no row yet. */
        unplaced?: true;
        /** How an unplaced shell ended. */
        ended?: EndedShell | undefined;
        /** Its lookup failed, so it may have ended unseen; the output poll asks again. */
        unconfirmed?: boolean;
      }
    >();
    type TrackedShell = NonNullable<ReturnType<typeof shells.get>>;
    /** Shells settled by a provisional report, until `shell.exited` confirms how they ended. */
    const settledShells = new Map<string, TrackedShell>();
    const rememberBounded = <V>(map: Map<string, V>, id: string, value: V) => {
      map.set(id, value);
      if (map.size > 128) map.delete(map.keys().next().value!);
    };

    // A held wake routes its shell launches only when T3 starts its run, so marks wait on the wake.
    const heldLaunch = (state: ThreadState, taskId: string) =>
      sessionsOf(state)
        .flatMap((session) => session.wakes)
        .find((wake) =>
          wake.events.some(
            (event) =>
              event.type === "session.tool.success" &&
              stringField(event.data.metadata, "shellID") === taskId &&
              event.data.metadata?.["exit"] === undefined &&
              event.data.metadata?.["signal"] === undefined &&
              event.data.metadata?.["timeout"] !== true,
          ),
        );
    const wakeLaunchingShell = (state: ThreadState, taskId: string) => {
      const wake = heldLaunch(state, taskId);
      return wake === undefined ||
        wake.ended.has(taskId) ||
        endedShells.has(taskId) ||
        (shellInfo.get(taskId)?.status ?? "running") !== "running" ||
        // An end report held with the launch replays after it.
        wake.events.some(
          (event) =>
            event.type === "session.inbox.enqueued" &&
            event.data.item.type === "synthetic" &&
            stringField(event.data.item.payload.metadata, "source") === "shell" &&
            stringField(event.data.item.payload.metadata, "shellID") === taskId,
        )
        ? undefined
        : wake;
    };
    let replaying: Wake | undefined;

    const owesReport = (state: ThreadState) =>
      state.wakes.length > 0 ||
      // OpenCode can park these reports on interrupt or start a wake to deliver them.
      // Keep them for routing without counting cancelled work as live.
      state.reports.values().some((entry) => !state.stoppedChildren.has(entry.childId));

    const hasPendingChildScripts = (state: ThreadState) =>
      [...pendingChildScripts.values()].some(
        (entry) =>
          (entry.root === state || entry.caller === state) &&
          ownedBy(entry.root.sessionId, entry.owner),
      );

    const owesWork = (state: ThreadState) =>
      state.pendingScriptDiscovery !== undefined ||
      hasPendingChildScripts(state) ||
      state.scriptJobs.size > 0 ||
      state.awaitedShellReports.size > 0 ||
      [...shells.values()].some((shell) => shell.state === state && shell.running) ||
      [...state.imageJobs.values()].some((job) => job.status === "running") ||
      owesReport(state) ||
      (state.subagent !== undefined && busy.has(state.sessionId)) ||
      [...state.calls.values()].some((call) => call.background);

    const hasBackground = (thread: ThreadState) => sessionsOf(thread).some(owesWork);

    const emitProviderThread = Effect.fnUntraced(function* (state: ThreadState) {
      const pendingBackgroundWork = hasBackground(state);
      state.publishedBackgroundWork = pendingBackgroundWork;
      yield* emit({
        type: "provider_thread.updated",
        driver,
        providerThread: state.providerThread,
        pendingBackgroundWork,
        ...(state.sessionScopedBackground === true ? { sessionScoped: true } : {}),
      });
    });

    // Goal changes share the event stream, so do not create a span per notification.
    const updateGoal = Effect.fnUntraced(function* (
      state: ThreadState,
      goal: typeof NativeGoal.Type,
    ) {
      state.goalRevision += 1;
      state.goalFresh = true;
      state.goalRefreshing = false;
      const now = yield* DateTime.now;
      const previous = state.providerThread.goal;
      // OpenCode reports no start, so the first sight of a goal counts as it. After a T3 restart
      // only the wording tells whether the saved goal is this one.
      const sameGoal =
        state.goalId === undefined
          ? previous?.objective === goal?.objective
          : state.goalId === goal?.id;
      state.goalId = goal?.id;
      state.providerThread = {
        ...state.providerThread,
        goal:
          goal === null
            ? null
            : {
                objective: goal.objective,
                status: goal.status,
                startedAt: (sameGoal ? previous?.startedAt : undefined) ?? DateTime.formatIso(now),
                checks: goal.rounds,
                ...(goal.reason === undefined ? {} : { lastCheck: goal.reason }),
              },
        updatedAt: now,
      };
      yield* emitProviderThread(state);
    });

    const readGoal = Effect.fn("OpenCode2Adapter.readGoal")(function* (state: ThreadState) {
      const revision = state.goalRevision;
      const result = yield* client.rpc.call({
        rpcID: "opencode.goal",
        method: "get",
        location: { directory: state.directory },
        input: { sessionID: state.sessionId },
      });
      const goal = yield* decodeGoal(result.output);
      return yield* lock.withPermit(
        Effect.gen(function* () {
          if (state.goalRevision !== revision) return false;
          yield* updateGoal(state, goal);
          return true;
        }),
      );
    });

    const setSessionStatus =
      /* Provider events include streaming deltas; avoid a span for each update. */
      Effect.fnUntraced(function* (
        status: OrchestrationV2ProviderSession["status"],
        lastError: string | null,
      ) {
        // The session is shared by every thread on this instance and is persisted
        // once per attached thread, so a repeat of the same state is not worth a write.
        if (session.status === status && session.lastError === lastError) return;
        session = { ...session, status, lastError, updatedAt: yield* DateTime.now };
        yield* emit({ type: "provider_session.updated", driver, providerSession: session });
      });

    const setStartupPhase = Effect.fnUntraced(function* (phase: string | undefined) {
      if (session.startupPhase === phase) return;
      const updatedAt = yield* DateTime.now;
      const { startupPhase: _reported, ...current } = session;
      session = { ...current, ...(phase === undefined ? {} : { startupPhase: phase }), updatedAt };
      yield* emit({ type: "provider_session.updated", driver, providerSession: session });
    });

    const ordinalOf = (turn: ActiveTurn, nativeId: string) => {
      const known = turn.ordinals.get(nativeId);
      if (known !== undefined) return known;
      const next = turn.nextOrdinal++;
      turn.ordinals.set(nativeId, next);
      return next;
    };

    const itemBase = (
      state: ThreadState,
      turn: ActiveTurn,
      nativeId: string,
      status: OrchestrationV2TurnItem["status"],
      startedAt: DateTime.Utc,
      completedAt: DateTime.Utc | null,
      updatedAt: DateTime.Utc,
    ) => ({
      id: idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId: nativeId }),
      threadId: turn.input.threadId,
      runId: turn.input.runId,
      nodeId: idAllocator.derive.nodeFromProviderItem({ driver, nativeItemId: nativeId }),
      providerThreadId: state.providerThread.id,
      providerTurnId: turn.providerTurn.id,
      nativeItemRef: ref(nativeId),
      parentItemId: null,
      ordinal: ordinalOf(turn, nativeId),
      status,
      title: null,
      startedAt,
      completedAt,
      updatedAt,
    });

    const emitNode = (
      state: ThreadState,
      turn: ActiveTurn,
      nativeId: string,
      kind: OrchestrationV2ExecutionNode["kind"],
      status: OrchestrationV2ExecutionNode["status"],
      startedAt: DateTime.Utc,
      completedAt: DateTime.Utc | null,
    ) =>
      emit({
        type: "node.updated",
        driver,
        node: {
          id: idAllocator.derive.nodeFromProviderItem({ driver, nativeItemId: nativeId }),
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          parentNodeId: turn.input.rootNodeId,
          rootNodeId: turn.input.rootNodeId,
          kind,
          status,
          countsForRun: false,
          providerThreadId: state.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: ref(nativeId),
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt,
          completedAt,
        },
      });

    const emitText = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      data: {
        readonly assistantMessageID: string;
        readonly ordinal: number;
        readonly text?: string;
      },
      kind: "text" | "reasoning",
      update: (current: string) => string,
      completed = "text" in data,
      phase?: "final_answer",
    ) {
      const nativeId = `${data.assistantMessageID}:${kind}:${data.ordinal}`;
      const updatedAt = yield* DateTime.now;
      const entry: OpenBlock = turn.texts.get(nativeId) ?? {
        block: data,
        kind,
        startedAt: updatedAt,
        text: "",
      };
      // A reasoning node carries no text, so later deltas of an open block leave it unchanged.
      const nodeUnchanged =
        kind === "reasoning" &&
        !completed &&
        entry.text.length > 0 &&
        entry.publishedFor === state.subagent;
      entry.text = update(entry.text);
      if (completed) turn.texts.delete(nativeId);
      else turn.texts.set(nativeId, entry);
      if (entry.text.length === 0) return;
      // Reports match the verbatim answer, even whitespace. Replaying earlier text as final must preserve it.
      if (completed && kind === "text" && phase === undefined) turn.answer = entry.text;
      // Some models send a "\n\n" text block before tool calls; publishing it leaves an empty message.
      if (kind === "text" && !turn.ordinals.has(nativeId) && entry.text.trim().length === 0) return;
      if (completed && kind === "text") turn.closingText = entry;
      const status = completed ? "completed" : "running";
      const completedAt = completed ? updatedAt : null;
      if (!nodeUnchanged) {
        entry.publishedFor = state.subagent;
        const nodeKind = kind === "text" ? "assistant_message" : "reasoning";
        yield* emitNode(state, turn, nativeId, nodeKind, status, entry.startedAt, completedAt);
      }
      const base = itemBase(state, turn, nativeId, status, entry.startedAt, completedAt, updatedAt);
      if (kind === "reasoning") {
        yield* emit({
          type: "turn_item.updated",
          driver,
          turnItem: { ...base, type: "reasoning", text: entry.text, streaming: !completed },
        });
        return;
      }
      const messageId = idAllocator.derive.messageFromProviderItem({
        driver,
        nativeItemId: nativeId,
      });
      const message: OrchestrationV2ConversationMessage = {
        createdBy: "agent",
        creationSource: "provider",
        id: messageId,
        threadId: turn.input.threadId,
        runId: turn.input.runId,
        nodeId: base.nodeId,
        role: "assistant",
        text: entry.text,
        attachments: [],
        streaming: !completed,
        createdAt: entry.startedAt,
        updatedAt,
      };
      yield* emit({ type: "message.updated", driver, message });
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...base,
          type: "assistant_message",
          messageId,
          text: entry.text,
          streaming: !completed,
          ...(phase === undefined ? {} : { phase }),
        },
      });
    });

    // Background reports delivered into a running turn never reach a wake, so show them here.
    const emitDeliveredReport = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      inboxId: string,
      report: BackgroundWorkReport,
    ) {
      // A report can land right after the answer; the reply to it must not fold the answer away.
      const answer = turn.closingText;
      if (answer !== undefined) {
        const nativeId = `${answer.block.assistantMessageID}:text:${answer.block.ordinal}`;
        turn.texts.set(nativeId, answer);
        yield* emitText(state, turn, answer.block, "text", (text) => text, true, "final_answer");
        turn.closingText = undefined;
      }
      const now = yield* DateTime.now;
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...itemBase(state, turn, inboxId, "completed", now, now, now),
          nodeId: turn.input.rootNodeId,
          type: "notification",
          ...backgroundWorkNotification([report]),
        },
      });
    });

    // T3's own prompts are sent while their turn is active, so only other clients reach here.
    const emitExternalPrompt = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      inboxId: string,
      text: string,
    ) {
      const now = yield* DateTime.now;
      const base = {
        ...itemBase(state, turn, inboxId, "completed", now, now, now),
        nodeId: turn.input.rootNodeId,
      };
      // History derives the same ID from the message ID, so a later snapshot does not duplicate it.
      const messageId = idAllocator.derive.messageFromProviderItem({
        driver,
        nativeItemId: inboxId,
      });
      yield* emit({
        type: "message.updated",
        driver,
        message: {
          createdBy: "user",
          creationSource: "provider",
          id: messageId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId: base.nodeId,
          role: "user",
          text,
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...base,
          createdBy: "user",
          creationSource: "provider",
          type: "user_message",
          messageId,
          inputIntent: "turn_start",
          text,
          attachments: [],
        },
      });
    });

    // Todo updates share the provider event span.
    const emitTodo = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      todos: typeof NativeTodoList.Type.todos,
    ) {
      turn.todoPlanId ??= yield* idAllocator.allocate.plan({
        threadId: turn.input.threadId,
        ...(turn.input.runId === null ? {} : { runId: turn.input.runId }),
        driver,
      });
      const nativeId = `${state.sessionId}:todo:${turn.providerTurn.id}`;
      const now = yield* DateTime.now;
      const startedAt = turn.startedAt.get(nativeId) ?? now;
      turn.startedAt.set(nativeId, startedAt);
      const steps: Array<OrchestrationV2PlanStep> = todos.flatMap((todo, index) =>
        todo.status === "cancelled"
          ? []
          : [
              {
                id: `${nativeId}:${index + 1}`,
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
      const base = itemBase(state, turn, nativeId, "completed", startedAt, now, now);
      yield* emitNode(state, turn, nativeId, "todo_list", "completed", startedAt, now);
      yield* emit({
        type: "plan.updated",
        driver,
        plan: {
          id: turn.todoPlanId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId: base.nodeId,
          kind: "todo_list",
          status: steps.every((step) => step.status === "completed") ? "completed" : "active",
          steps,
        },
      });
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...base,
          type: "todo_list",
          title: "Todo list",
          planId: turn.todoPlanId,
          steps,
        },
      });
    });

    const emitTool = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      id: string,
      status: "running" | "completed" | "failed" | "interrupted",
      result?: {
        readonly output: string | undefined;
        readonly nativeTaskId?: string;
        readonly metadata: unknown;
        readonly files?: ReadonlyArray<{ readonly uri: string; readonly mime: string }>;
        readonly sessionScoped?: boolean;
      },
    ) {
      const tool = turn.tools.get(id);
      if (tool === undefined) return;
      if (tool.name === "todowrite") {
        if (status === "running") return;
        if (status === "completed" && isNativeTodoList(result?.metadata)) {
          const projected = yield* emitTodo(state, turn, result.metadata.todos).pipe(
            Effect.as(true),
            Effect.catchTags({
              IdAllocatorV2AllocationError: (error) =>
                Effect.logWarning("Could not allocate an OpenCode todo list.", error).pipe(
                  Effect.as(false),
                ),
            }),
          );
          if (projected) return;
        }
      }
      if (tool.name === "execute" && status === "completed") {
        // A fast script can enqueue its result before the tool returns its job ID.
        const id = stringField(result?.metadata, "jobID");
        if (
          id !== undefined &&
          ![...state.reports.values()].some((entry) => entry.childId === id)
        ) {
          state.scriptJobs.add(id);
          yield* syncRosterAncestors(state);
        }
      }
      if (tool.name === "cancel" && status === "completed") {
        // OpenCode sends no report for a cancelled job. Finished jobs still send theirs.
        for (const line of result?.output?.split("\n") ?? []) {
          if (!line.startsWith("Cancelled ") || !line.endsWith(".")) continue;
          const id = line.slice("Cancelled ".length, -1);
          state.scriptJobs.delete(id);
          state.scriptJobSessions.delete(id);
          state.pendingScriptDiscovery?.add(id);
        }
        yield* syncRosterAncestors(state);
      }
      if (tool.name === "experimental_image_generate" && status === "completed") {
        const jobID = stringField(result?.metadata, "jobID");
        const path = stringField(result?.metadata, "path");
        const model = stringField(result?.metadata, "model");
        if (jobID !== undefined && path !== undefined && model !== undefined) {
          // Tool success acknowledges launch, not the background image's outcome.
          if (
            state.imageJobs.get(jobID)?.status !== undefined &&
            state.imageJobs.get(jobID)?.status !== "running"
          )
            return;
          if (!state.imageJobs.has(jobID))
            state.imageJobs.set(jobID, {
              turn,
              toolId: id,
              tool,
              previewed: false,
              path,
              model,
              status: "running",
            });
          status = "running";
          yield* syncRosterAncestors(state);
        }
      }
      const updatedAt = yield* DateTime.now;
      const startedAt = turn.startedAt.get(id) ?? updatedAt;
      const completedAt = status === "running" ? null : updatedAt;
      const nativeId = `${turn.scope}${id}`;
      const settled =
        status === "completed" && openCodeCommandFailed(tool.name, result?.metadata)
          ? "failed"
          : status;
      yield* emitNode(state, turn, nativeId, "tool_call", settled, startedAt, completedAt);
      const mcpOwnerThreadId = rootOf(state).providerThread.appThreadId ?? turn.input.threadId;
      const mcpServerName =
        status === "running" ? undefined : yield* mcpServerNameFor(mcpOwnerThreadId);
      const nestedSentMessages: Array<{
        readonly index: number;
        readonly messageId: string;
        readonly sentMessage: string;
      }> = [];
      const seenSentMessages = new Set<string>();
      if (mcpServerName !== undefined) {
        for (const { index, input } of openCodeCodeModeSentMessages(
          result?.metadata,
          mcpServerName,
        )) {
          const messageId = `${nativeId}:${SEND_TO_USER_TOOL_NAME}:${index}`;
          const existing = turn.takenSentMessages.get(messageId);
          if (existing !== undefined) {
            if (existing !== null) {
              seenSentMessages.add(existing);
              nestedSentMessages.push({ index, messageId, sentMessage: existing });
            }
            continue;
          }
          const recovered = yield* mcpSessions.takeToolResult(
            mcpOwnerThreadId,
            SEND_TO_USER_TOOL_NAME,
            input,
          );
          const sentMessage = sentMessageFromToolItem({
            toolName: SEND_TO_USER_TOOL_NAME,
            output: recovered,
          });
          turn.takenSentMessages.set(messageId, sentMessage ?? null);
          if (sentMessage !== undefined) {
            seenSentMessages.add(sentMessage);
            nestedSentMessages.push({ index, messageId, sentMessage });
          }
        }
      }
      // Strip only a duplicate returned sentMessage so images and other fields stay on the wrapper
      // while nested send_to_user calls emit in their original call order.
      const turnItem = openCodeToolTurnItem(
        {
          ...itemBase(state, turn, nativeId, settled, startedAt, completedAt, updatedAt),
          ...(settled === "interrupted" && turn.stoppedAwaitingApproval?.has(id)
            ? { toolNonExecutionKind: TOOL_STOPPED_AWAITING_APPROVAL }
            : {}),
          ...(result?.nativeTaskId === undefined
            ? {}
            : { nativeItemRef: ref(result.nativeTaskId) }),
        },
        {
          name: tool.name,
          input: tool.input,
          output: stripOpenCodeReturnedSentMessage(tool.name, result?.output, seenSentMessages),
          files: result?.files,
          completedMetadata:
            status === "completed" || result?.nativeTaskId !== undefined
              ? result?.metadata
              : undefined,
        },
      );
      yield* emit({
        type: "turn_item.updated",
        driver,
        ...(result?.sessionScoped === true ? { sessionScoped: true } : {}),
        turnItem,
      });
      if (status === "running" || mcpServerName === undefined) return;
      // A script that returns the reference already renders through its own item.
      const returnedPage =
        turnItem.type === "dynamic_tool" ? htmlRenderFromToolItem(turnItem) : undefined;
      const pages = openCodeCodeModeHtmlRenders(result?.metadata, mcpServerName);
      const recoveredItems: Array<{
        readonly index: number;
        readonly id: string;
        readonly toolName: string;
        readonly input: Record<string, unknown>;
        readonly output: Record<string, unknown>;
      }> = nestedSentMessages.map(({ index, messageId, sentMessage }) => ({
        index,
        id: messageId,
        toolName: `t3-code.${SEND_TO_USER_TOOL_NAME}`,
        input: { message: sentMessage },
        output: { sentMessage },
      }));
      for (const { index, input } of pages) {
        const pageId = `${nativeId}:${HTML_RENDER_TOOL_NAME}:${index}`;
        if (turn.takenPages.has(pageId)) continue;
        turn.takenPages.add(pageId);
        const page = yield* mcpSessions.takeHtmlRender(mcpOwnerThreadId, input);
        if (page === undefined || page.attachmentId === returnedPage?.attachmentId) continue;
        recoveredItems.push({
          index,
          id: pageId,
          toolName: `t3-code.${HTML_RENDER_TOOL_NAME}`,
          input: { title: page.title, height: page.height },
          output: { htmlRender: page },
        });
      }
      recoveredItems.sort((left, right) => left.index - right.index);
      for (const item of recoveredItems) {
        yield* emitNode(state, turn, item.id, "tool_call", "completed", startedAt, updatedAt);
        yield* emit({
          type: "turn_item.updated",
          driver,
          turnItem: {
            ...itemBase(state, turn, item.id, "completed", startedAt, updatedAt, updatedAt),
            type: "dynamic_tool",
            toolName: item.toolName,
            input: item.input,
            output: item.output,
          },
        });
      }
    });

    const emitCompaction = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      status: "running" | "completed" | "failed" | "interrupted",
      summary?: string,
    ) {
      const compaction = turn.compaction;
      if (compaction === undefined) return;
      const updatedAt = yield* DateTime.now;
      const completedAt = status === "running" ? null : updatedAt;
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...itemBase(
            state,
            turn,
            compaction.nativeId,
            status,
            compaction.startedAt,
            completedAt,
            updatedAt,
          ),
          nodeId: turn.input.rootNodeId,
          type: "compaction",
          driver,
          title:
            status === "running"
              ? "Compacting context"
              : status === "completed"
                ? "Context compacted"
                : status === "failed"
                  ? "Compaction failed"
                  : "Compaction interrupted",
          ...(summary === undefined || summary.length === 0 ? {} : { summary }),
        },
      });
      // The pre-compaction step would otherwise settle the turn as its newest usage.
      if (status === "completed") turn.lastStep = undefined;
      if (status === "completed" && state.providerThread.contextUsage !== null) {
        state.providerThread = {
          ...state.providerThread,
          contextUsage: null,
          updatedAt,
        };
        yield* emitProviderThread(state);
      }
      if (status !== "running") turn.compaction = undefined;
    });

    const emitRetry = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      status: "running" | TurnTerminal["status"],
      failure?: OrchestrationV2ProviderFailure,
    ) {
      const retry = turn.retry;
      const reason = failure ?? retry?.failure;
      // Runless children have no turn.terminal to carry a direct quota rejection.
      if (!reason || (!retry && !(state.subagent && reason.class === "usage_limit"))) return;
      const item = {
        driver,
        failure: reason,
        threadId: turn.input.threadId,
        runId: turn.input.runId,
        nodeId: turn.input.rootNodeId,
        providerThreadId: state.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        itemOrdinal: ordinalOf(turn, `terminal-failure:${turn.providerTurn.id}`),
      };
      const now = yield* DateTime.now;
      yield* emit({
        type: "turn_item.updated",
        driver,
        ...(state.subagent && {
          retryModel:
            state.providerThread.nativeMetadata?.modelSelection?.model ??
            turn.input.modelSelection.model,
        }),
        turnItem: retry
          ? makeProviderRetryTurnItem({
              ...item,
              retry: retry.retry,
              status,
              startedAt: retry.startedAt,
              updatedAt: now,
            })
          : makeProviderFailureTurnItem({ ...item, occurredAt: now }),
      });
    });

    const updateRetry = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      { attempt, error }: Pick<EventOf<"session.retry.scheduled">["data"], "attempt" | "error">,
      delayMs: number,
    ) {
      const previous = turn.retry;
      const now = yield* DateTime.now;
      const startedAt = previous?.startedAt ?? now;
      const retryDelayMs = Math.max(0, Math.trunc(delayMs));
      const nowMs = DateTime.toEpochMillis(now);
      const afterDelay = nowMs + retryDelayMs + PROVIDER_RETRY_BUDGET_MS;
      turn.retry = {
        retry: {
          // OpenCode counts the first request as attempt 1, so its first retry is attempt 2.
          attempt: Math.max(1, attempt - 1),
          maxAttempts: null,
          retryDelayMs,
        },
        failure: makeProviderFailure({
          message: readableProviderErrorMessage(error.message, error.status, error.response?.body),
          code: error.type,
          class: isUsageLimit(error) ? "usage_limit" : "provider_error",
          retryable: true,
        }),
        startedAt,
        // A wait the provider announced that alone outlasts the budget, such as a usage limit's
        // reset, is not a failing provider: the attempt after it gets the budget instead. Host
        // sleep during that wait moves the deadline too, so later retries cap it again.
        deadline:
          retryDelayMs >= PROVIDER_RETRY_BUDGET_MS
            ? afterDelay
            : Math.min(previous?.deadline ?? nowMs + PROVIDER_RETRY_BUDGET_MS, afterDelay),
      };
      yield* emitRetry(state, turn, "running");
      if (previous === undefined) {
        yield* Effect.forkIn(watchRetry(state, turn, startedAt), sessionScope);
      }
    });

    // OpenCode 2 keeps retrying a failing provider for about an hour; one watcher fiber per
    // retry window ends the turn at the budget, as the Codex and Claude adapters do.
    const watchRetry: (
      state: ThreadState,
      turn: ActiveTurn,
      startedAt: DateTime.Utc,
    ) => Effect.Effect<void> = Effect.fnUntraced(function* (state, turn, startedAt) {
      // The provider's first output ends the window; a later retry starts one with a new startedAt.
      const current = () =>
        state.active === turn && turn.retry?.startedAt === startedAt ? turn.retry : undefined;
      for (let retry = current(); retry !== undefined; retry = current()) {
        const sliceStartedAt = DateTime.toEpochMillis(yield* DateTime.now);
        const remaining = retry.deadline - sliceStartedAt;
        if (remaining > 0) {
          const slice = Math.min(remaining, RETRY_WATCH_SLICE_MS);
          yield* Effect.sleep(slice);
          // Host sleep is not retrying. It makes a short slice overrun, whether timers fire late on
          // wake or pause while the wall clock jumps; such a slice is not counted at all.
          const elapsed = DateTime.toEpochMillis(yield* DateTime.now) - sliceStartedAt;
          const latest = current();
          if (latest !== undefined && elapsed > slice + HOST_SLEEP_TOLERANCE_MS) {
            turn.retry = { ...latest, deadline: latest.deadline + elapsed };
          }
          continue;
        }
        yield* lock.withPermit(
          Effect.gen(function* () {
            const expired = current();
            if (
              expired === undefined ||
              expired.deadline > DateTime.toEpochMillis(yield* DateTime.now)
            ) {
              return;
            }
            markUnsettled(state);
            yield* finishTurn(state, {
              status: "failed",
              failure: { ...expired.failure, retryable: null },
            });
            // Not awaited under the lock: a slow OpenCode must not stall the session's other threads.
            yield* client.session
              .interrupt({ sessionID: Session.ID.make(state.sessionId) })
              .pipe(
                Effect.timeout("2 seconds"),
                Effect.ignore({ log: true }),
                Effect.forkIn(sessionScope, { startImmediately: true }),
              );
          }),
        );
      }
    });

    // A background child's question outlives its parent's turn; keep the ingestor from dismissing it.
    const retainedRequestsOf = (turn: ActiveTurn) => {
      const ids = [...pending.values()].flatMap((entry) =>
        entry.turn === turn ? [entry.request.id] : [],
      );
      return ids.length === 0 ? {} : { retainedRuntimeRequestIds: ids };
    };

    const emitProviderTurn = (turn: ActiveTurn, providerTurn: OrchestrationV2ProviderTurn) =>
      emit({
        type: "provider_turn.updated",
        driver,
        threadId: turn.input.threadId,
        providerTurn,
        ...(providerTurn.completedAt === null ? {} : retainedRequestsOf(turn)),
      });

    const makeTurn = (
      owner: TurnOwner,
      providerTurn: OrchestrationV2ProviderTurn,
      options: { readonly scope: string; readonly awaitingStart: boolean },
    ): ActiveTurn => ({
      input: owner,
      providerTurn,
      texts: new Map(),
      recoveredStreams: new Set(),
      answer: undefined,
      closingText: undefined,
      tools: new Map(),
      startedAt: new Map(),
      ordinals: new Map(),
      nextOrdinal: providerTurn.ordinal * 100 + 1,
      usage: { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0 },
      startedSteps: 0,
      missedEvents: false,
      steps: 0,
      models: new Set(),
      reportedModel: undefined,
      lastStep: undefined,
      before: undefined,
      compaction: undefined,
      compactions: 0,
      todoPlanId: undefined,
      retry: undefined,
      interrupted: false,
      interruptAttempts: 0,
      interruptConfirmed: false,
      stopRequests: 0,
      stoppedJobs: undefined,
      stoppedAwaitingApproval: undefined,
      unsent: false,
      submitting: false,
      promptId: undefined,
      promptQueued: false,
      awaitingFirstMessage: false,
      goalShowStarts: undefined,
      steers: new Map(),
      settledInbox: new Set(),
      serverExits,
      steerReconciliation: undefined,
      takenPages: new Set(),
      takenSentMessages: new Map(),
      heldEnd: undefined,
      awaitingStart: options.awaitingStart,
      scope: options.scope,
      usedSubagents: false,
    });

    const emitSubagent = Effect.fnUntraced(function* (call: SubagentCall) {
      const updatedAt = yield* DateTime.now;
      const { turn, state } = call;
      const nodeId = idAllocator.derive.nodeFromProviderItem({
        driver,
        nativeItemId: call.nativeId,
      });
      const completedAt = isOrchestrationV2WorkActive(call.status)
        ? null
        : (call.completedAt ?? updatedAt);
      const childProviderThreadId = call.child?.providerThread.id ?? null;
      const childThreadId = call.child?.subagent?.appThread.id ?? null;
      yield* emit({
        type: "node.updated",
        driver,
        node: {
          id: nodeId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          parentNodeId: turn.input.rootNodeId,
          rootNodeId: turn.input.rootNodeId,
          kind: "subagent",
          status: call.status,
          countsForRun: false,
          providerThreadId: childProviderThreadId ?? state.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: ref(call.nativeId),
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: call.startedAt,
          completedAt,
        },
      });
      yield* emit({
        type: "subagent.updated",
        driver,
        subagent: {
          id: nodeId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          parentNodeId: turn.input.rootNodeId,
          origin: "provider_native",
          createdBy: "agent",
          driver,
          providerInstanceId: instanceId,
          providerThreadId: childProviderThreadId,
          childThreadId,
          nativeTaskRef: ref(call.nativeId),
          prompt: call.prompt,
          title: call.title,
          model: call.model,
          status: call.status,
          result: call.result,
          startedAt: call.startedAt,
          completedAt,
          updatedAt,
        },
      });
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          id: idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId: call.nativeId }),
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId,
          providerThreadId: state.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: ref(call.nativeId),
          parentItemId: null,
          ordinal: call.ordinal,
          status: call.status,
          title: call.title,
          startedAt: call.startedAt,
          completedAt,
          updatedAt,
          type: "subagent",
          subagentId: nodeId,
          origin: "provider_native",
          driver,
          providerInstanceId: instanceId,
          childThreadId,
          prompt: call.prompt,
          result: call.result,
        },
      });
      yield* syncRosterAncestors(call.state);
    });

    const backgroundTasks = (state: ThreadState) => {
      const sessions = sessionsOf(state);
      const roster: Array<
        import("@t3tools/contracts/orchestrationV2").OrchestrationV2PendingBackgroundTask
      > = runningCalls(state)
        .filter((call) => call.background)
        .map((call) => ({
          taskId: call.nativeId,
          kind: "subagent" as const,
          ...(call.title?.trim() ? { description: call.title.trim() } : {}),
          ...(call.child?.subagent === undefined
            ? {}
            : { childThreadId: call.child.subagent.appThread.id }),
        }));
      for (const [taskId, shell] of shells) {
        if (shell.running && sessions.includes(shell.state)) {
          roster.push({
            taskId,
            kind: "command",
            description: shell.command,
            ...(shell.awaited === true ? { awaited: true } : {}),
            ...(shell.needsUserAction === true ? { needsUserAction: true } : {}),
            ...(shell.state.subagent === undefined
              ? {}
              : { parentTaskId: shell.state.subagent.call.nativeId }),
          });
        }
      }
      for (const session of sessions) {
        for (const taskId of session.scriptJobs) {
          roster.push({ taskId, kind: "background_task", description: "Code Mode script" });
        }
      }
      const imageTasks = sessions.flatMap((session) =>
        [...session.imageJobs.entries()].flatMap(([taskId, job]) =>
          job.status === "running"
            ? [
                {
                  taskId,
                  kind: "background_task" as const,
                  description: `Image generation (${job.model})`,
                },
              ]
            : [],
        ),
      );
      return roster.concat(imageTasks);
    };

    const syncRoster = Effect.fnUntraced(function* (state: ThreadState) {
      const current = state.providerThread.pendingBackgroundTasks ?? [];
      const running = backgroundTasks(state);
      // Leaving the roster ends the run's wait, so lost work stays listed until it is reported.
      const unreported =
        state.active === undefined
          ? state.lostTasks.filter(
              ({ taskId }) =>
                current.some((task) => task.taskId === taskId) &&
                !running.some((task) => task.taskId === taskId),
            )
          : [];
      const allTasks = running.concat(unreported);
      if (
        state.publishedBackgroundWork === hasBackground(state) &&
        current.length === allTasks.length &&
        current.every(
          (task, index) =>
            task.taskId === allTasks[index]?.taskId &&
            task.description === allTasks[index]?.description &&
            task.awaited === allTasks[index]?.awaited &&
            task.needsUserAction === allTasks[index]?.needsUserAction &&
            (task.kind === "subagent" ? task.childThreadId : undefined) ===
              (allTasks[index]?.kind === "subagent" ? allTasks[index]?.childThreadId : undefined),
        )
      ) {
        return;
      }
      state.providerThread = {
        ...state.providerThread,
        pendingBackgroundTasks: allTasks,
        updatedAt: yield* DateTime.now,
      };
      yield* emitProviderThread(state);
    });

    const syncRosterAncestors = Effect.fnUntraced(function* (state: ThreadState) {
      let current: ThreadState | undefined = state;
      while (current !== undefined) {
        yield* syncRoster(current);
        current = current.subagent?.call.state;
      }
    });

    // Only a pending subagent has a run that stores its turns, so it stays pending until the report
    // that wakes it. The limit covers a report that never comes.
    const awaitShellReport = Effect.fnUntraced(function* (state: ThreadState, id: string) {
      state.awaitedShellReports.add(id);
      yield* Effect.suspend(() =>
        state.awaitedShellReports.delete(id) ? syncRosterAncestors(state) : Effect.void,
      ).pipe(lock.withPermit, Effect.delay(SHELL_REPORT_TIMEOUT), Effect.forkIn(sessionScope));
    });

    const refreshDirectory = Effect.fnUntraced(function* (state: ThreadState) {
      while (state.directoryInvalidation !== undefined) {
        const invalidation = state.directoryInvalidation;
        const native = yield* client.session.get({ sessionID: Session.ID.make(state.sessionId) });
        // A move clears the invalidation and another reconnect replaces it.
        if (state.directoryInvalidation !== invalidation) continue;
        state.directory = native.location.directory;
        state.directoryInvalidation = undefined;
      }
    });

    const lookupShell = Effect.fn("OpenCode2Adapter.lookupShell")(function* (
      id: string,
      shell: TrackedShell,
    ) {
      const get = (directory: string) =>
        client.shell.get({ id: Shell.ID.make(id), location: { directory } });
      const found = yield* get(shell.directory).pipe(
        Effect.catchTags({
          // Jobs omit the launch directory. The shell may have started on either side of a missed move.
          ShellNotFoundError: Effect.fnUntraced(function* (error) {
            if (!shell.directoryUnconfirmed) return yield* error;
            yield* refreshDirectory(shell.state);
            if (shell.directory === shell.state.directory) return yield* error;
            return yield* get(shell.state.directory);
          }),
        }),
      );
      shell.directory = found.location.directory;
      shell.directoryUnconfirmed = false;
      return found.data;
    }, Effect.timeout(INVENTORY_TIMEOUT));

    /** How a shell ended, or undefined while it runs. */
    const lookupShellEnd = (id: string, shell: TrackedShell, reported?: EndedShell) =>
      lookupShell(id, shell).pipe(
        Effect.map((info) =>
          info.status === "running" ? undefined : endedShell(info, shell.directory),
        ),
        // A restarted server forgets its shells, but the report stays in history.
        Effect.catchTags({
          ShellNotFoundError: () =>
            Effect.succeed<EndedShell>(
              reported ?? { status: "interrupted", directory: shell.directory },
            ),
        }),
      );

    const fetchShellOutput = Effect.fn("OpenCode2Adapter.fetchShellOutput")(function* (
      id: string,
      snapshot: { shell: TrackedShell; cursor: number; output: string },
      settled = false,
    ) {
      // A recovery timeout can leave the job tracked before its directory was confirmed.
      if (snapshot.shell.directoryUnconfirmed) yield* lookupShell(id, snapshot.shell);
      let { cursor, output } = snapshot;
      let delta = "";
      // Bound each read and retained UI text; the native byte cursor must never use JS string lengths.
      for (let page = 0; page < (settled ? 5 : 4); page++) {
        const { data } = yield* client.shell.output({
          id: Shell.ID.make(id),
          location: { directory: snapshot.shell.directory },
          cursor,
          limit: 65536,
        });
        output += data.output;
        delta += data.output;
        const start = Math.max(0, output.length - 262144);
        output = output.slice(splitsSurrogatePair(output, start) ? start + 1 : start);
        const previous = cursor;
        cursor = data.cursor;
        if (data.cursor >= data.size || data.cursor <= previous) break;
        if (settled && data.size - data.cursor > 262144) {
          cursor = data.size - 262144;
          output = "";
          delta = "";
        }
      }
      return { cursor, output, delta };
    }, Effect.timeout(INVENTORY_TIMEOUT));

    const commitShellOutput = (
      shell: TrackedShell,
      next: { readonly cursor: number; readonly output: string; readonly delta: string },
    ) => {
      if (next.cursor <= shell.cursor) return "";
      shell.cursor = next.cursor;
      shell.output = next.output;
      return next.delta;
    };

    const readShellOutput = Effect.fn("OpenCode2Adapter.readShellOutput")(function* (
      id: string,
      settled = false,
    ) {
      const shell = shells.get(id);
      if (shell === undefined) return "";
      const next = yield* fetchShellOutput(
        id,
        { shell, cursor: shell.cursor, output: shell.output },
        settled,
      );
      return commitShellOutput(shell, next);
    });

    // Matches the wire's outputOmitted test, so whitespace cannot spend the one running row.
    const needsOutputRow = (shell: TrackedShell) =>
      shell.outputPublished !== true && shell.output.trim().length > 0;

    const readShellDelta = (id: string, settled = false) =>
      readShellOutput(id, settled).pipe(
        Effect.tapCause((cause) => Effect.logDebug("Could not read OpenCode shell output.", cause)),
        Effect.orElseSucceed(() => ""),
      );

    const shellOutputTarget = (id: string, shell: TrackedShell) =>
      shell.turn === undefined || shell.toolId === undefined || shell.tool === undefined
        ? {
            threadId: shell.state.providerThread.appThreadId ?? input.threadId,
            itemId: idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId: id }),
          }
        : {
            threadId: shell.turn.input.threadId,
            itemId: idAllocator.derive.turnItemFromProviderItem({
              driver,
              nativeItemId: `${shell.turn.scope}${shell.toolId}`,
            }),
          };

    const emitShellOutputDelta = (id: string, chunk: string, replace = false) => {
      if (chunk.length === 0) return Effect.void;
      const shell = shells.get(id);
      if (shell === undefined) return Effect.void;
      const { threadId, itemId } = shellOutputTarget(id, shell);
      return emit({
        type: "command_output.delta",
        driver,
        threadId,
        itemId,
        chunk,
        ...(replace ? { replace: true } : {}),
      });
    };

    const emitShell = Effect.fnUntraced(function* (
      id: string,
      status: "running" | "completed" | "failed" | "interrupted",
      exit?: number,
      target?: TrackedShell,
    ) {
      const shell = target ?? shells.get(id);
      if (shell === undefined) return;
      // Live output streams via command_output.delta. A running row stores output once so the wire
      // flags it fetchable (the fetch reads the live tail); settlement stores the bounded tail.
      const output = status !== "running" || needsOutputRow(shell) ? shell.output : undefined;
      if (output !== undefined) shell.outputPublished = true;
      if (shell.turn === undefined || shell.toolId === undefined || shell.tool === undefined) {
        const updatedAt = yield* DateTime.now;
        const { threadId, itemId } = shellOutputTarget(id, shell);
        yield* emit({
          type: "turn_item.updated",
          driver,
          sessionScoped: true,
          turnItem: {
            id: itemId,
            threadId,
            runId: shell.recoveredRunId ?? null,
            nodeId: null,
            providerThreadId: shell.state.providerThread.id,
            providerTurnId: null,
            nativeItemRef: ref(id),
            parentItemId: null,
            ordinal: 0,
            status,
            title: null,
            startedAt: shell.startedAt ?? updatedAt,
            completedAt: status === "running" ? null : updatedAt,
            updatedAt,
            type: "command_execution",
            input: shell.command,
            ...(output === undefined ? {} : { output }),
            ...(exit === undefined ? {} : { exitCode: exit }),
          },
        });
        shell.published = true;
        return;
      }
      shell.turn.tools.set(shell.toolId, shell.tool);
      const { runId } = shell.turn.input;
      yield* emitTool(shell.state, shell.turn, shell.toolId, status, {
        output,
        nativeTaskId: id,
        metadata: { shellID: id, exit },
        // A live run still has the earlier status queued, which would overwrite a direct write.
        sessionScoped:
          target !== undefined &&
          runId !== null &&
          rootOf(shell.state).active?.input.runId !== runId,
      });
      shell.turn.tools.delete(shell.toolId);
      shell.published = true;
    });

    const stopScript = Effect.fn("OpenCode2Adapter.stopScript")(function* (
      state: ThreadState,
      id: string,
    ) {
      if (!state.scriptJobs.has(id)) return;
      yield* connection.cancelScript(id).pipe(Effect.timeout(INVENTORY_TIMEOUT));
      state.scriptJobs.delete(id);
      state.scriptJobSessions.delete(id);
      state.pendingScriptDiscovery?.add(id);
      state.stoppedChildren.add(id);
      yield* syncRosterAncestors(state);
    });

    const stopShell = Effect.fn("OpenCode2Adapter.stopShell")(function* (
      id: string,
      shouldStop?: () => boolean,
    ) {
      const shell = shells.get(id);
      if (shell === undefined || !shell.running) return;
      if (shouldStop !== undefined && !shouldStop()) return;
      // OpenCode accepts removal in the wrong directory without stopping the job.
      if (shell.directoryUnconfirmed) yield* lookupShell(id, shell);
      if (shouldStop !== undefined && !shouldStop()) return;
      const fromStart = shell.cursor === 0;
      const delta = yield* readShellDelta(id, true);
      if (shouldStop !== undefined && !shouldStop()) return;
      // Replace when reading from byte 0 or after a >256 KiB settled skip where delta is the whole tail.
      yield* emitShellOutputDelta(id, delta, fromStart || delta.length === shell.output.length);
      shell.stopping = true;
      yield* client.shell
        .remove({
          id: Shell.ID.make(id),
          location: { directory: shell.directory },
        })
        .pipe(
          Effect.timeout(INVENTORY_TIMEOUT),
          Effect.onError(() =>
            Effect.sync(() => {
              shell.stopping = false;
            }),
          ),
        );
      shell.stopping = false;
      shell.running = false;
      shell.state.stoppedChildren.add(id);
      yield* emitShell(id, "interrupted");
      shells.delete(id);
      shellInfo.delete(id);
      yield* syncRosterAncestors(shell.state);
    });

    /** Shows a recovered shell on its call's row, or on its own when history named no call. */
    // Only emits rows, inside its caller's span.
    const placeShell = Effect.fnUntraced(function* (id: string, shell: TrackedShell) {
      const { ended } = shell;
      delete shell.unplaced;
      shell.running = ended === undefined;
      // Its run may have been stopped meanwhile; naming the shell still gets the row stored.
      yield* emitShell(id, ended?.status ?? "running", ended?.exit, shell);
      if (ended === undefined) return yield* emitShellOutputDelta(id, shell.output, true);
      shells.delete(id);
      shellInfo.delete(id);
      endedShells.delete(id);
      if (ended.provisional === true) rememberBounded(settledShells, id, shell);
    });

    // Runs once per reconciled turn and usually finds nothing, so it shares the caller's span.
    const placeRemainingShells = Effect.fnUntraced(
      function* (states: ReadonlyArray<ThreadState>) {
        for (const [id, shell] of shells) {
          if (shell.unplaced !== true || shell.stopping === true || !states.includes(shell.state))
            continue;
          yield* placeShell(id, shell);
          yield* syncRosterAncestors(shell.state);
        }
      },
      (effect) => lock.withPermit(effect),
    );

    const confirmShell = Effect.fn("OpenCode2Adapter.confirmShell")(function* (
      id: string,
      shell: TrackedShell,
    ) {
      const ended = yield* lookupShellEnd(id, shell);
      yield* lock.withPermit(
        Effect.gen(function* () {
          if (shells.get(id) !== shell || !shell.running) return;
          shell.unconfirmed = false;
          if (ended === undefined) return;
          yield* readShellDelta(id, true);
          shell.ended = ended;
          yield* placeShell(id, shell);
          yield* syncRosterAncestors(shell.state);
        }),
      );
    });

    const recoverShells = Effect.fn("OpenCode2Adapter.recoverShells")(
      function* (state: ThreadState) {
        if (compareSemverVersions(connection.version, "2.2.1") < 0) return;
        const jobs =
          compareSemverVersions(connection.version, "2.2.6") >= 0 &&
          connection.shellJobs !== undefined
            ? yield* connection.shellJobs(state.sessionId).pipe(Effect.option)
            : undefined;
        const data =
          jobs?._tag === "Some"
            ? jobs.value.data.map((job) => ({
                id: Shell.ID.make(job.shellID),
                command: job.command,
                metadata: { sessionID: job.sessionID },
              }))
            : [
                ...(yield* client.shell.list({ location: { directory: state.directory } })).data,
                // shell.list sees only one directory. A move can precede the launch's tool result.
                ...[...shellInfo.values()].filter(
                  (info) =>
                    info.status === "running" &&
                    info.directory !== undefined &&
                    info.directory !== state.directory,
                ),
              ];
        for (const info of data) {
          const sessionId = stringField(info.metadata, "sessionID");
          const owner =
            sessionId === undefined
              ? undefined
              : (threads.get(sessionId) ??
                ownerOf(sessionId) ??
                (jobs?._tag === "Some" ? state : undefined));
          if (owner === undefined || !sessionsOf(state).includes(owner)) continue;
          if (!shells.has(info.id)) {
            if (state.active === undefined && !hasBackground(state)) {
              state.sessionScopedBackground = true;
              delete state.publishedBackgroundWork;
            }
            const target = requestTurn(owner.sessionId);
            const marked = state.providerThread.pendingBackgroundTasks?.find(
              (task) => task.taskId === info.id,
            );
            const held = wakeLaunchingShell(state, info.id);
            const startedIn =
              shellInfo.get(info.id)?.directory ?? held?.shellDirectories.get(info.id);
            shells.set(info.id, {
              state: owner,
              directory: startedIn ?? owner.directory,
              directoryUnconfirmed:
                startedIn === undefined && owner.directoryInvalidation !== undefined,
              ...(target === undefined
                ? {
                    recoveredRunId:
                      marked?.runId ??
                      (owner.providerThread.lastRunOrdinal === null
                        ? null
                        : idAllocator.derive.run({
                            threadId: owner.providerThread.appThreadId ?? input.threadId,
                            ordinal: owner.providerThread.lastRunOrdinal,
                          })),
                  }
                : {
                    turn: target.turn,
                    toolId: info.id,
                    tool: { name: "shell", input: { command: info.command } },
                  }),
              command: info.command,
              awaited: marked?.awaited === true || held?.awaited.has(info.id) === true,
              ...(marked?.needsUserAction === true || held?.needsUserAction.has(info.id) === true
                ? { needsUserAction: true }
                : {}),
              running: true,
              output: "",
              cursor: 0,
              // The running turn's history, read next, names the call.
              ...(owner.active === undefined && rootOf(owner).stopDuringReconnect === 0
                ? {}
                : { unplaced: true }),
            });
          }
        }
        for (const [id, shell] of shells) {
          if (!shell.running || !sessionsOf(state).includes(shell.state)) continue;
          yield* Effect.gen(function* () {
            const info = yield* lookupShell(id, shell).pipe(
              Effect.catchTags({ ShellNotFoundError: () => Effect.undefined }),
            );
            if (info === undefined) {
              const root = rootOf(shell.state);
              const lost = backgroundTasks(root).find((task) => task.taskId === id);
              shellInfo.delete(id);
              shell.running = false;
              if (shell.unplaced === true) {
                shell.ended = { status: "interrupted", directory: shell.directory };
              } else {
                yield* emitShell(id, "interrupted");
                shells.delete(id);
              }
              if (shell.serverExited === true && lost !== undefined) {
                // A new session first sees a recovered shell on the turn that resumed it.
                const runId = shell.recoveredRunId ?? null;
                root.lostTasks.push(runId === null ? lost : { ...lost, runId });
              }
              return;
            }
            shell.serverExited = false;
            shell.startedAt = DateTime.makeUnsafe(info.time.started);
            const fromStart = shell.cursor === 0;
            const delta = yield* readShellDelta(id, info.status !== "running");
            shell.running = info.status === "running";
            if (shell.unplaced === true) {
              if (!shell.running) shell.ended = endedShell(info, shell.directory);
            } else if (!shell.running) {
              if (shellInfo.has(id)) shellInfo.set(id, { ...info, directory: shell.directory });
              yield* emitShell(id, endedShellStatus(info), info.exit);
              shells.delete(id);
            } else {
              if (shell.published !== true || needsOutputRow(shell))
                yield* emitShell(id, "running");
              yield* emitShellOutputDelta(id, delta, fromStart);
            }
          }).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not recover an OpenCode shell.", cause).pipe(
                Effect.andThen(
                  shell.published === true || shell.unplaced === true
                    ? Effect.void
                    : emitShell(id, "running"),
                ),
              ),
            ),
          );
        }
      },
      (effect, state) =>
        lock.withPermit(
          effect.pipe(
            Effect.timeout(INVENTORY_TIMEOUT),
            Effect.ensuring(
              Effect.gen(function* () {
                for (const [id, shell] of shells) {
                  if (
                    shell.running &&
                    shell.published !== true &&
                    shell.unplaced !== true &&
                    sessionsOf(state).includes(shell.state)
                  )
                    yield* emitShell(id, "running");
                }
                if (rootOf(state).stopDuringReconnect === 0) yield* syncRosterAncestors(state);
              }),
            ),
          ),
        ),
    );

    const withReportedModel = (
      providerThread: OrchestrationV2ProviderThread,
      model: ModelRef | undefined,
    ): OrchestrationV2ProviderThread => {
      if (model === undefined) return providerThread;
      const modelSelection: ModelSelection = {
        instanceId,
        model: `${model.providerID}/${model.id}`,
        options: model.variant === undefined ? [] : [{ id: "variant", value: model.variant }],
      };
      if (
        providerThread.nativeMetadata?.modelSelection !== undefined &&
        modelSelectionsEqual(providerThread.nativeMetadata.modelSelection, modelSelection)
      )
        return providerThread;
      return {
        ...providerThread,
        nativeMetadata: { ...providerThread.nativeMetadata, modelSelection },
      };
    };

    const writeSubagentInstructions = Effect.fnUntraced(function* (
      sessionId: string,
      root: ThreadState,
    ) {
      const instructions = root.subagentInstructions;
      if (instructions === undefined || instructions.sessions.has(sessionId)) return;
      instructions.sessions.add(sessionId);
      // Forked: the event stream must not wait for this, and a child can be gone by now.
      yield* client.session.instructions.entry
        .put({
          sessionID: Session.ID.make(sessionId),
          key: INSTRUCTIONS_KEY,
          value: instructions.value,
        })
        .pipe(
          Effect.catch((cause) => {
            instructions.sessions.delete(sessionId);
            return Effect.logWarning(
              "Could not give an OpenCode subagent T3 Code's instructions.",
              cause,
            );
          }),
          Effect.forkIn(sessionScope, { startImmediately: true }),
        );
    });

    const attachChild = Effect.fnUntraced(function* (call: SubagentCall, childId: string) {
      if (call.child !== undefined) return;
      retiredStrays.delete(childId);
      pendingChildScripts.delete(childId);
      const info = announced.get(childId);
      announced.delete(childId);
      const now = yield* DateTime.now;
      const nodeId = idAllocator.derive.nodeFromProviderItem({
        driver,
        nativeItemId: call.nativeId,
      });
      const childThreadId = idAllocator.derive.subagentThread({
        driver,
        nativeThreadId: childId,
        providerInstanceId: instanceId,
      });
      const providerThreadId = idAllocator.derive.providerThread({
        driver,
        nativeThreadId: childId,
        providerInstanceId: instanceId,
      });
      const previous = threads.get(childId);
      const reported = previous?.providerThread.nativeMetadata?.modelSelection;
      call.model =
        info?.model === undefined
          ? (call.model ?? reported?.model ?? null)
          : `${info.model.providerID}/${info.model.id}`;
      call.title = call.title ?? info?.title ?? null;
      const parentThread = call.turn.input.appThread;
      const appThread = makeSubagentChildThread({
        parentThread,
        childThreadId,
        parentNodeId: nodeId,
        activeProviderThreadId: providerThreadId,
        providerInstanceId: instanceId,
        modelSelection: {
          instanceId,
          model: call.model ?? call.turn.input.modelSelection.model,
        },
        title: subagentThreadTitle({
          parentTitle: parentThread.title,
          title: call.title,
          prompt: call.prompt,
          ordinal: call.ordinal,
        }),
        now,
        createdBy: "agent",
        creationSource: "provider",
      });
      const providerThread: OrchestrationV2ProviderThread = {
        id: providerThreadId,
        driver,
        providerInstanceId: instanceId,
        providerSessionId: input.providerSessionId,
        appThreadId: childThreadId,
        ownerNodeId: nodeId,
        nativeThreadRef: ref(childId),
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        ...(reported === undefined ? {} : { nativeMetadata: { modelSelection: reported } }),
      };
      // A call to a running child steers that run; OpenCode reports it once for all its calls.
      if (previous?.active !== undefined) call.run = previous.subagent?.turns;
      const subagent = {
        call,
        appThread,
        turns: previous?.subagent?.turns ?? 0,
        prompt: call.prompt,
        queued: undefined,
      };
      const child =
        previous ?? newThreadState(childId, providerThread, call.state.directory, subagent);
      child.subagent = subagent;
      child.sessionScopedBackground = false;
      child.model = info?.model ?? child.model;
      child.providerThread = withReportedModel(providerThread, info?.model);
      child.directory = call.state.directory;
      child.agent = info?.agent ?? call.agent ?? child.agent;
      child.rules = info?.permissions ?? child.rules;
      threads.set(childId, child);
      childOwners.set(childId, rootOf(call.state));
      call.child = child;
      // A nested call's own turn has no run; the outermost call's run is the one that shows it.
      const runId = callsAbove(childId).at(-1)?.turn.input.runId ?? null;
      yield* emit({
        type: "app_thread.created",
        driver,
        appThread,
        ...(runId === null ? {} : { runId }),
      });
      yield* emitProviderThread(child);
      yield* emitSubagent(call);
      // Reused child sessions may retain old mode rules; refresh policy as soon as the call identifies them.
      if (info === undefined) {
        yield* writeRules(child, rootOf(call.state).policy).pipe(
          Effect.timeout(REQUEST_REPLY_TIMEOUT),
          Effect.ignore({ log: true }),
        );
      }
      // A resumed or missed child was never announced, or has an earlier turn's instructions.
      yield* writeSubagentInstructions(childId, rootOf(call.state));
    });

    const settleCall: (
      call: SubagentCall,
      status: OrchestrationV2Subagent["status"],
      result?: string,
    ) => Effect.Effect<void> = Effect.fnUntraced(function* (call, status, result) {
      if (!isOrchestrationV2WorkActive(call.status)) return;
      call.status = status;
      call.completedAt = yield* DateTime.now;
      if (result !== undefined) call.result = result;
      call.state.calls.delete(call.nativeId);
      const child = call.child;
      if (child !== undefined) {
        for (const nested of Array.from(child.calls.values())) {
          if (nested.background) continue;
          yield* settleCall(nested, status === "completed" ? "interrupted" : status);
        }
        if (child.active !== undefined && status !== "completed") {
          yield* finishTurn(child, { status: "interrupted" });
        }
        child.sessionScopedBackground = false;
        child.providerThread = {
          ...child.providerThread,
          status: "idle",
          updatedAt: call.completedAt,
        };
        yield* emitProviderThread(child);
      }
      yield* emitSubagent(call);
    });

    const startChildTurn = Effect.fnUntraced(function* (child: ThreadState) {
      const subagent = child.subagent;
      if (subagent === undefined || child.active !== undefined) return;
      subagent.turns += 1;
      for (const call of callsAttachedTo(child)) call.run ??= subagent.turns;
      const startedAt = yield* DateTime.now;
      const nativeTurnId = `${child.sessionId}:turn:${subagent.turns}`;
      const rootNodeId = idAllocator.derive.nodeFromProviderItem({
        driver,
        nativeItemId: `${nativeTurnId}:root`,
      });
      const providerTurn: OrchestrationV2ProviderTurn = {
        id: idAllocator.derive.providerTurn({ driver, nativeTurnId }),
        providerThreadId: child.providerThread.id,
        nodeId: rootNodeId,
        runAttemptId: null,
        nativeTurnRef: ref(nativeTurnId, "weak"),
        ordinal: subagent.turns,
        status: "running",
        startedAt,
        completedAt: null,
      };
      const turn = makeTurn(
        {
          appThread: subagent.appThread,
          threadId: subagent.appThread.id,
          runId: null,
          runOrdinal: subagent.call.turn.input.runOrdinal,
          rootNodeId,
          modelSelection: subagent.appThread.modelSelection,
          runtimePolicy: subagent.call.turn.input.runtimePolicy,
        },
        providerTurn,
        { scope: `${nativeTurnId}:tool:`, awaitingStart: false },
      );
      turn.before = subagent.queued;
      subagent.queued = undefined;
      child.active = turn;
      child.sessionScopedBackground = false;
      yield* emit({
        type: "node.updated",
        driver,
        node: {
          id: rootNodeId,
          threadId: turn.input.threadId,
          runId: null,
          parentNodeId: null,
          rootNodeId,
          kind: "root_turn",
          status: "running",
          countsForRun: false,
          providerThreadId: child.providerThread.id,
          providerTurnId: providerTurn.id,
          nativeItemRef: ref(nativeTurnId, "weak"),
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt,
          completedAt: null,
        },
      });
      yield* emitProviderTurn(turn, providerTurn);
      const prompt = subagent.prompt;
      subagent.prompt = undefined;
      if (prompt !== undefined && prompt.length > 0) {
        const nativeId = `${nativeTurnId}:prompt`;
        const artifacts = makeSubagentConversationArtifacts({
          messageId: idAllocator.derive.messageFromProviderItem({ driver, nativeItemId: nativeId }),
          senderThreadId: subagent.call.turn.input.threadId,
          turnItemId: idAllocator.derive.turnItemFromProviderItem({
            driver,
            nativeItemId: nativeId,
          }),
          threadId: turn.input.threadId,
          rootNodeId,
          providerThreadId: child.providerThread.id,
          providerTurnId: providerTurn.id,
          nativeItemRef: ref(nativeId, "weak"),
          role: "user",
          text: prompt,
          ordinal: ordinalOf(turn, nativeId),
          now: startedAt,
        });
        yield* emit({ type: "message.updated", driver, message: artifacts.message });
        yield* emit({ type: "turn_item.updated", driver, turnItem: artifacts.turnItem });
      }
    });

    const offerWake = Effect.fnUntraced(function* (state: ThreadState, wake: Wake) {
      const route = state.providerThread.appThreadId;
      if (route === null || wake.messageId === undefined) return;
      const notification = backgroundWorkNotification(wake.reports);
      yield* continuationRequests.offer({
        threadId: route,
        providerThreadId: state.providerThread.id,
        driver,
        detail: wake.detail,
        messageId: wake.messageId,
        ...(notification === null ? {} : { notification }),
        dispatchIfCurrent: (dispatch) =>
          wake.dropped ? Effect.succeedNone : Effect.asSome(dispatch),
      });
    });

    // Fork and rollback cut at the first message delivered into the turn, which may not be its prompt.
    const startHistoryAt = (turn: ActiveTurn, messageId: string) => {
      if (!turn.awaitingFirstMessage || turn.missedEvents) return;
      turn.awaitingFirstMessage = false;
      // A buffered wake's mark on the turn outlives the id it starts at.
      turn.providerTurn = {
        ...turn.providerTurn,
        nativeTurnRef: { ...turn.providerTurn.nativeTurnRef, ...ref(messageId, "weak") },
      };
    };

    const settleSteer = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      inboxID: string,
      delivered: boolean,
      atPromptStart = false,
    ) {
      const steer = turn.steers.get(inboxID);
      if (steer === undefined) return;
      turn.steers.delete(inboxID);
      state.strandedSteers.delete(inboxID);
      turn.settledInbox.add(inboxID);
      if (delivered) {
        recordAppNotes(state.deliveredAppNotes, steer.appNotes ?? []);
        yield* emit({
          ...steer.event,
          status: "completed",
          ...(atPromptStart ? { atPromptStart: true } : {}),
        });
      } else if (!turn.interrupted) yield* emit({ ...steer.event, status: "cancelled" });
      yield* Deferred.succeed(steer.admitted, undefined);
    });

    const stopSteerReconciliation = (turn: ActiveTurn) =>
      Effect.suspend(() => {
        const reconciliation = turn.steerReconciliation;
        turn.steerReconciliation = undefined;
        return reconciliation === undefined ? Effect.void : Fiber.interrupt(reconciliation);
      });

    // For a turn that goes on or ends another way, so its terminal does not carry the held failure.
    const reportHeldFailure = Effect.fnUntraced(function* (state: ThreadState, turn: ActiveTurn) {
      const end = turn.heldEnd;
      if (end?.status !== "failed") return;
      turn.heldEnd = undefined;
      if (turn.retry !== undefined) {
        yield* emitRetry(state, turn, "failed", end.failure);
        turn.retry = undefined;
        return;
      }
      const nativeItemId = `execution-failure:${end.marker?.idleID ?? turn.providerTurn.id}`;
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: makeProviderFailureTurnItem({
          id: idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId }),
          driver,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId: turn.input.rootNodeId,
          providerThreadId: state.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          itemOrdinal: ordinalOf(turn, nativeItemId),
          failure: end.failure,
          occurredAt: yield* DateTime.now,
        }),
      });
    });

    const clearHeldEnd = Effect.fnUntraced(function* (state: ThreadState, turn: ActiveTurn) {
      yield* reportHeldFailure(state, turn);
      turn.heldEnd = undefined;
      turn.serverExits = serverExits;
      yield* stopSteerReconciliation(turn);
    });

    // Child sessions are announced before call progress names them; use announcements to stop unnamed children.
    const childrenOf = (call: SubagentCall) =>
      call.child === undefined
        ? [...announced.values()].flatMap((info) =>
            info.parentID === call.state.sessionId ? [info.sessionID] : [],
          )
        : [call.child.sessionId];

    const stopChild = (caller: ThreadState, childId: string) => {
      caller.stoppedChildren.add(childId);
      return client.session.interrupt({ sessionID: Session.ID.make(childId) }).pipe(
        Effect.catchTags({ SessionNotFoundError: () => Effect.void }),
        Effect.timeout(INTERRUPT_TIMEOUT),
        Effect.tapCause((cause) =>
          Effect.logWarning("Could not stop an OpenCode subagent.", cause),
        ),
        Effect.exit,
        Effect.map(Exit.isSuccess),
      );
    };

    // Stop lists background work before its interrupt lands, and the turn can launch more until then.
    // Every launch precedes the turn's end, so what that list missed is known here.
    const stopLateLaunches = Effect.fnUntraced(function* (
      state: ThreadState,
      stoppedJobs: ReadonlySet<string>,
    ) {
      const callers = sessionsOf(state);
      const lateShells = [...shells].flatMap(([id, shell]) =>
        shell.running && !stoppedJobs.has(id) && callers.includes(shell.state)
          ? [stopShell(id)]
          : [],
      );
      const lateScripts = callers.flatMap((caller) =>
        [...caller.scriptJobs].flatMap((id) =>
          stoppedJobs.has(id) ? [] : [stopScript(caller, id)],
        ),
      );
      for (const caller of callers) {
        for (const report of caller.reports.values()) caller.stoppedChildren.add(report.childId);
      }
      const lateCalls = runningCalls(state)
        .filter((call) => call.background && !call.stopped)
        .map(
          Effect.fnUntraced(function* (call) {
            call.stopped = true;
            const reached = yield* Effect.forEach(
              childrenOf(call),
              (id) => stopChild(call.state, id),
              { concurrency: "unbounded" },
            );
            if (reached.every(Boolean)) yield* settleCall(call, "interrupted");
          }),
        );
      // The event lock is held here, so one slow stop must not add to the next one's wait.
      yield* Effect.all(
        [
          ...[...lateShells, ...lateScripts].map((stop) => stop.pipe(Effect.ignore({ log: true }))),
          ...lateCalls,
        ],
        { concurrency: "unbounded", discard: true },
      );
      yield* syncRosterAncestors(state);
    });

    const finishTurn = Effect.fnUntraced(function* (
      state: ThreadState,
      terminal: TurnTerminal,
      threadDisposition: "reusable" | "broken" = "reusable",
    ) {
      const turn = state.active;
      if (turn === undefined) return;
      const directory = directoryOf(turn.input.runtimePolicy.cwd);
      const lastStep = turn.lastStep;
      let window = windowOf(turn.input.runtimePolicy.cwd, turn.input.modelSelection.model);
      // Await any cold-start catalog refresh before clearing state.active so interruption keeps the turn recoverable.
      const waitedForModels =
        lastStep !== undefined &&
        window === undefined &&
        threadDisposition === "reusable" &&
        terminal.status === "completed";
      if (waitedForModels) {
        const done = yield* startModelRefresh(directory);
        yield* Deferred.await(done).pipe(Effect.timeout("2 seconds"), Effect.ignore);
        if (state.active !== turn) return;
        if (shouldHoldTurn(state, turn)) {
          turn.heldEnd = terminal;
          return;
        }
        window = windowOf(turn.input.runtimePolicy.cwd, turn.input.modelSelection.model);
      }
      if (terminal !== turn.heldEnd) yield* reportHeldFailure(state, turn);
      const promptDropped = terminal.status !== "completed" && turn.unsent;
      // Background subagents have their own sessions, so only losing OpenCode's session ends them.
      const endsBackground = terminal.status === "failed" && threadDisposition === "broken";
      // A bare /goal adds nothing to OpenCode's history unless an execution joined its turn.
      if (turn.goalShowStarts === state.starts && !turn.missedEvents) {
        turn.providerTurn = {
          ...turn.providerTurn,
          nativeTurnRef: ref(GOAL_SHOW + turn.providerTurn.id, "weak"),
        };
      }
      state.active = undefined;
      yield* stopSteerReconciliation(turn);
      for (const [inboxID, steer] of turn.steers) {
        state.strandedSteers.add(inboxID);
        if (steer.status === "accepted") continue;
        yield* Deferred.fail(
          steer.admitted,
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver,
            detail: `OpenCode turn ${turn.providerTurn.id} ended before the steer was accepted`,
          }),
        );
      }
      for (const entry of pending.values()) {
        const background = callsAbove(entry.sessionId).some((call) => call.background);
        if (
          entry.sessionId === state.sessionId ||
          (endsBackground ? entry.state === state : entry.turn === turn && !background)
        ) {
          yield* settleRequest(entry, "cancelled");
        }
      }
      const completedAt = yield* DateTime.now;
      for (const open of turn.texts.values()) {
        yield* emitText(state, turn, open.block, open.kind, (text) => text, true);
      }
      for (const id of turn.tools.keys()) {
        if ([...state.imageJobs.values()].some((job) => job.turn === turn && job.toolId === id))
          continue;
        yield* emitTool(
          state,
          turn,
          id,
          terminal.status === "completed" ? "completed" : "interrupted",
        );
      }
      for (const call of endsBackground ? runningCalls(state) : Array.from(state.calls.values())) {
        if (!endsBackground && (call.turn !== turn || call.background)) continue;
        yield* settleCall(call, terminal.status === "completed" ? "completed" : terminal.status);
      }
      if (state.subagent !== undefined) {
        yield* emit({
          type: "node.updated",
          driver,
          node: {
            id: turn.input.rootNodeId,
            threadId: turn.input.threadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: turn.input.rootNodeId,
            kind: "root_turn",
            status: terminal.status,
            countsForRun: false,
            providerThreadId: state.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            nativeItemRef: turn.providerTurn.nativeTurnRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: turn.providerTurn.startedAt,
            completedAt,
          },
        });
      }
      yield* emitCompaction(state, turn, terminal.status === "failed" ? "failed" : "interrupted");
      yield* emitRetry(
        state,
        turn,
        terminal.status,
        terminal.status === "failed" ? terminal.failure : undefined,
      );
      yield* emitProviderTurn(turn, {
        ...turn.providerTurn,
        status: terminal.status,
        completedAt,
        ...(promptDropped ? { promptDropped: true } : {}),
        turnTokenUsage: turnTokenUsage(turn, terminal.status),
        ...(turn.reportedModel === undefined ? {} : { model: turn.reportedModel }),
        ...(lastStep === undefined
          ? {}
          : { tokenUsage: stepTokenUsage(lastStep, window, completedAt) }),
      });
      // Subagent turns are runless; their calls own settlement.
      if (state.subagent !== undefined) {
        const call = state.subagent.call;
        for (const attached of callsAttachedTo(state)) {
          if (attached.run === state.subagent.turns) attached.answer = turn.answer;
        }
        if (!call.background && terminal.status !== "completed") {
          yield* settleCall(call, terminal.status);
        }
        if (terminal.status === "failed") {
          // Background calls settle when the parent reads a report; failed children have no report.
          // Fail every attached call so earlier background calls cannot leave phantom work,
          // regardless of which call joined last or is still foreground.
          for (const attached of callsAttachedTo(state)) {
            yield* settleCall(attached, terminal.status, terminal.failure.message);
          }
        }
        return;
      }
      state.providerThread = {
        ...state.providerThread,
        status: threadDisposition === "broken" ? "error" : "idle",
        updatedAt: completedAt,
      };
      yield* emitProviderThread(state);
      // The turn's end is already recorded, so slow stops cannot extend it. The terminal waits for
      // them: once it is out, the server no longer reads how this turn's background work ended.
      if (turn.stoppedJobs !== undefined && !endsBackground && state.publishedBackgroundWork) {
        yield* stopLateLaunches(state, turn.stoppedJobs);
      }
      const anyActive = [...threads.values()].some(
        (candidate) => candidate.subagent === undefined && candidate.active !== undefined,
      );
      yield* setSessionStatus(pending.size > 0 ? "waiting" : anyActive ? "running" : "ready", null);
      // A steering interrupt also leaves background calls reporting to this turn.
      const childTurnsContinue =
        (terminal.status === "failed" || terminal.status === "interrupted") &&
        !endsBackground &&
        runningCalls(state).some((call) => call.background);
      const base = {
        type: "turn.terminal" as const,
        driver,
        // Native forks change thread IDs; terminal events must retain the recorded start identity.
        providerThreadId: turn.providerTurn.providerThreadId,
        providerTurnId: turn.providerTurn.id,
        runOrdinal: turn.input.runOrdinal,
        threadDisposition,
        ...(promptDropped ? { promptDropped: true as const } : {}),
        ...(childTurnsContinue ? { childTurnsContinue: true as const } : {}),
        ...retainedRequestsOf(turn),
      };
      yield* emit(
        terminal.status === "failed"
          ? {
              ...base,
              status: "failed",
              failure: terminal.failure,
              failureItemOrdinal: ordinalOf(turn, `terminal-failure:${turn.providerTurn.id}`),
              ...(turn.retry === undefined
                ? {}
                : { retry: turn.retry.retry, retryStartedAt: turn.retry.startedAt }),
            }
          : { ...base, status: terminal.status, failure: null },
      );
      // Cold servers list models lazily; refresh unknown windows off-stream for the next turn.
      if (window === undefined && !waitedForModels && threadDisposition === "reusable") {
        yield* startModelRefresh(directory);
      }
    });

    // OpenCode waits forever on unanswered requests; stop that run and keep its end from settling the next.
    const abandonRequest = Effect.fnUntraced(function* (state: ThreadState, reason: string) {
      yield* Effect.logWarning("Could not answer an OpenCode request; ending its turn.", {
        reason,
      });
      if (state.active === undefined) return;
      markUnsettled(state);
      yield* finishTurn(state, {
        status: "failed",
        failure: makeProviderFailure({
          message: "OpenCode is waiting on a request T3 Code couldn't answer.",
          class: "provider_error",
        }),
      });
      yield* client.session
        .interrupt({ sessionID: Session.ID.make(state.sessionId) })
        .pipe(Effect.timeout("2 seconds"), Effect.ignore({ log: true }));
    });

    const forgetRequest = Effect.fnUntraced(function* (entry: PendingRequest) {
      if (!pending.delete(entry.request.id)) return false;
      if (pending.size === 0 && session.status === "waiting") {
        yield* setSessionStatus("running", null);
      }
      return true;
    });

    // The orchestrator already recorded T3-owned answers; only forget them here.
    const settleRequest = Effect.fnUntraced(function* (
      entry: PendingRequest,
      status: "resolved" | "cancelled",
    ) {
      if (!(yield* forgetRequest(entry)) || entry.answering) return;
      const now = yield* DateTime.now;
      const itemStatus = status === "resolved" ? "completed" : "cancelled";
      yield* emit({
        type: "runtime_request.updated",
        driver,
        threadId: entry.turn.input.threadId,
        runtimeRequest: { ...entry.request, status, resolvedAt: now },
      });
      yield* emit({
        type: "node.updated",
        driver,
        node: { ...entry.node, status: itemStatus, completedAt: now },
      });
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: { ...entry.item, status: itemStatus, completedAt: now, updatedAt: now },
      });
    });

    const noteDecline = (
      sessionId: string,
      request: { readonly action: string; readonly resources: ReadonlyArray<string> },
    ) =>
      client.session
        .synthetic({
          sessionID: Session.ID.make(sessionId),
          text: declinedNote(request.action, request.resources),
          delivery: "steer",
          resume: false,
        })
        .pipe(Effect.timeout(REQUEST_REPLY_TIMEOUT), Effect.ignore({ log: true }));

    // Without a message OpenCode aborts the asking step; a message lets that session carry on.
    const stopStaleRequest = (
      sessionId: string,
      native: { readonly type: "permission" | "form"; readonly id: string },
      carryOn = false,
    ): Effect.Effect<void> =>
      native.type === "permission"
        ? client.permission
            .reply({
              sessionID: Session.ID.make(sessionId),
              requestID: Permission.ID.make(native.id),
              decision: "reject",
              ...(carryOn ? { message: DECLINED } : {}),
            })
            .pipe(
              Effect.catchTags(permissionGone),
              Effect.timeout(REQUEST_REPLY_TIMEOUT),
              Effect.ignore({ log: true }),
            )
        : client.session.form
            .cancel({
              sessionID: sessionId,
              formID: Form.ID.make(native.id),
              ...(carryOn ? { message: DISMISSED } : {}),
            })
            .pipe(
              Effect.catchTags(formGone),
              Effect.timeout(REQUEST_REPLY_TIMEOUT),
              Effect.ignore({ log: true }),
            );

    // T3 expired pre-load requests and no longer shows them; stop them so OpenCode cannot wait forever.
    const stopLeftoverRequests = Effect.fnUntraced(function* (state: ThreadState) {
      const sessionID = Session.ID.make(state.sessionId);
      const listed = yield* Effect.all([
        client.permission.list({ sessionID }),
        client.session.form.list({ sessionID }),
      ]).pipe(Effect.timeout(ACTIVE_CHECK_TIMEOUT), Effect.option);
      if (listed._tag === "None") {
        return yield* Effect.logWarning("Could not list an OpenCode session's open requests.");
      }
      const [permissions, forms] = listed.value;
      if (permissions.length === 0 && forms.length === 0) return;
      markUnsettled(state);
      for (const request of permissions) {
        yield* stopStaleRequest(state.sessionId, { type: "permission", id: request.id });
      }
      for (const form of forms) {
        yield* stopStaleRequest(state.sessionId, { type: "form", id: form.id });
      }
    });

    // The thread a child was left from when that thread was loaded.
    const leftoverOwner = Effect.fnUntraced(function* (sessionId: string) {
      let current = sessionId;
      let created: DateTime.Utc | undefined;
      while (ownerOf(current) === undefined) {
        const info: Session.Info = yield* client.session.get({
          sessionID: Session.ID.make(current),
        });
        if (info.parentID === undefined) return undefined;
        current = info.parentID;
        created = info.time.created;
      }
      const owner = ownerOf(current);
      return created !== undefined &&
        owner?.loadedAt !== undefined &&
        DateTime.isLessThan(created, owner.loadedAt)
        ? owner
        : undefined;
    }, Effect.timeout(INVENTORY_TIMEOUT));

    // Nobody can answer a child left from before its thread was loaded, unless the parent took it
    // back meanwhile or another app shares the server.
    const releaseRequest = Effect.fnUntraced(
      function* (asked: AskedRequest, loading?: ThreadState) {
        if (connection.external) return;
        const request = asked.type === "permission" ? asked.request : asked.form;
        const sessionId = request.sessionID;
        const owner = yield* leftoverOwner(sessionId);
        if (owner === undefined || (loading !== undefined && owner !== loading)) return;
        // Another provider session that loaded the thread since may be showing the request.
        const answerable = () =>
          ownerOf(sessionId) !== undefined || latestLoads.get(owner.sessionId) !== owner.loadedAt;
        if (answerable()) return;
        if (asked.type === "permission" && !declineNotes.has(request.id)) {
          declineNotes.add(request.id);
          if (declineNotes.size > 128) declineNotes.delete(declineNotes.keys().next().value!);
          yield* noteDecline(sessionId, asked.request);
          if (answerable()) return;
        }
        yield* stopStaleRequest(sessionId, { type: asked.type, id: request.id }, true);
      },
      Effect.ignore({ log: true }),
    );

    // Only the loading thread's, and only what was read before the load returned: a later read can be
    // ahead of the event that hands a child back. The timeout ends reads, never an answer under way.
    const releaseLeftoverChildren = Effect.fnUntraced(
      function* (state: ThreadState) {
        if (connection.external) return;
        const active = yield* client.session.active();
        const answers: Array<Fiber.Fiber<void>> = [];
        const release = <E>(list: Effect.Effect<ReadonlyArray<AskedRequest>, E>) =>
          list.pipe(
            Effect.flatMap((requests) =>
              Effect.forEach(requests, (request) => releaseRequest(request, state), {
                discard: true,
              }).pipe(Effect.forkIn(sessionScope)),
            ),
            Effect.map((answer) => answers.push(answer)),
            Effect.ignore({ log: true }),
          );
        yield* Effect.forEach(
          Object.keys(active).filter((id) => ownerOf(id) === undefined),
          (id) => {
            const sessionID = Session.ID.make(id);
            return Effect.all(
              [
                release(
                  Effect.map(client.permission.list({ sessionID }), (requests) =>
                    requests.map((request) => ({ type: "permission", request })),
                  ),
                ),
                release(
                  Effect.map(client.session.form.list({ sessionID }), (forms) =>
                    forms.map((form) => ({ type: "form", form })),
                  ),
                ),
              ],
              { concurrency: 2, discard: true },
            );
          },
          { concurrency: 16, discard: true },
        );
        yield* Fiber.joinAll(answers);
      },
      Effect.timeout(INVENTORY_TIMEOUT),
      Effect.ignore({ log: true }),
    );

    const showRequest = Effect.fnUntraced(function* (
      sessionId: string,
      native: PendingRequest["native"],
      body:
        | {
            readonly type: "approval_request";
            readonly requestKind: Extract<
              OrchestrationV2TurnItem,
              { type: "approval_request" }
            >["requestKind"];
            readonly prompt: string;
            readonly options: Extract<
              OrchestrationV2TurnItem,
              { type: "approval_request" }
            >["options"];
          }
        | {
            readonly type: "user_input_request";
            readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
          },
    ) {
      const target = requestTurn(sessionId);
      if (target === undefined) return;
      const { state, turn } = target;
      if ([...pending.values()].some((entry) => entry.native.id === native.id)) return;
      const now = yield* DateTime.now;
      const requestId = yield* idAllocator.allocate.runtimeRequest({
        driver,
        providerTurnId: turn.providerTurn.id,
        nativeRequestId: native.id,
      });
      const nodeId = idAllocator.derive.approvalNode({ requestId });
      const request: OrchestrationV2RuntimeRequest = {
        id: requestId,
        nodeId,
        providerTurnId: turn.providerTurn.id,
        nativeRequestRef: ref(native.id),
        kind: body.type === "approval_request" ? body.requestKind : "user_input",
        status: "pending",
        responseCapability: { type: "live", providerSessionId: input.providerSessionId },
        createdAt: now,
        resolvedAt: null,
      };
      const node: OrchestrationV2ExecutionNode = {
        id: nodeId,
        threadId: turn.input.threadId,
        runId: turn.input.runId,
        parentNodeId: turn.input.rootNodeId,
        rootNodeId: turn.input.rootNodeId,
        kind: body.type,
        status: "waiting",
        countsForRun: false,
        providerThreadId: state.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        nativeItemRef: ref(native.id),
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      };
      const base = {
        id: idAllocator.derive.approvalTurnItem({ requestId }),
        threadId: turn.input.threadId,
        runId: turn.input.runId,
        nodeId,
        providerThreadId: state.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        nativeItemRef: ref(native.id),
        parentItemId: null,
        ordinal: ordinalOf(turn, native.id),
        status: "waiting" as const,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      };
      const item: OrchestrationV2TurnItem =
        body.type === "approval_request"
          ? {
              ...base,
              title: native.type === "permission" ? native.action : null,
              type: "approval_request",
              requestId,
              requestKind: body.requestKind,
              prompt: body.prompt,
              ...(body.options === undefined ? {} : { options: body.options }),
            }
          : {
              ...base,
              title: "User input",
              type: "user_input_request",
              requestId,
              questions: body.questions,
            };
      pending.set(requestId, {
        request,
        item,
        node,
        state,
        turn,
        sessionId,
        answering: false,
        native,
      });
      yield* emit({ type: "node.updated", driver, node });
      yield* emit({ type: "turn_item.updated", driver, turnItem: item });
      // A response can commit as soon as the actionable request is published.
      yield* emit({
        type: "runtime_request.updated",
        driver,
        threadId: turn.input.threadId,
        runtimeRequest: request,
      });
      yield* setSessionStatus("waiting", null);
    });

    const onPermissionAsked = Effect.fnUntraced(function* (data: Permission.Request) {
      const asker = threads.get(data.sessionID);
      const tool = data.source === undefined ? undefined : asker?.active?.tools.get(data.source.id);
      const toolName = tool?.name;
      // OpenCode names the folder, not the file, and every thread's attachments are in that folder.
      const asksForAttachments =
        data.action === "external_directory" &&
        (yield* Effect.filter(data.resources, isAttachmentsFolder)).length > 0;
      const file = toolName === "read" ? stringField(tool?.input, "path") : undefined;
      // An external server may open a file on another machine.
      if (asksForAttachments && asker !== undefined && file && !connection.external) {
        const owner = rootOf(asker).providerThread.appThreadId;
        const allowed =
          owner !== null &&
          data.resources.length === 1 &&
          (yield* (
            host.canReadThreadAttachment?.(owner, paths.resolve(asker.directory, file)) ??
            Effect.succeed(false)
          )) &&
          (yield* deliver(
            client.permission
              .reply({
                sessionID: Session.ID.make(data.sessionID),
                requestID: Permission.ID.make(data.id),
                decision: "once",
              })
              .pipe(Effect.catchTags(permissionGone)),
          ));
        if (allowed) return;
      }
      const save = asksForAttachments ? [] : (data.save ?? []);
      yield* showRequest(
        data.sessionID,
        {
          type: "permission",
          id: data.id,
          action: data.action,
          resources: data.resources,
          save,
          tool:
            data.source === undefined || asker?.active === undefined
              ? undefined
              : { id: data.source.id, turn: asker.active },
        },
        {
          type: "approval_request",
          requestKind: openCodePermissionRequestKind(data.action, toolName),
          prompt: data.resources.length === 0 ? data.action : data.resources.join("\n"),
          options: [
            { decision: "cancel", label: "Cancel" },
            { decision: "decline", label: "Decline" },
            ...(save.length > 0
              ? [
                  {
                    decision: "acceptForSession" as const,
                    label: sessionGrantLabel(data.action, save),
                  },
                ]
              : []),
            { decision: "accept", label: "Approve" },
          ],
        },
      );
    });

    const onFormCreated = Effect.fnUntraced(function* (form: NativeForm) {
      const target = requestTurn(form.sessionID);
      if (target === undefined) return;
      const { state } = target;
      const mapped = formQuestions(form);
      if ("questions" in mapped) {
        return yield* showRequest(
          form.sessionID,
          { type: "form", id: form.id, form },
          { type: "user_input_request", questions: mapped.questions },
        );
      }
      // Cancel reports user Stop; record failure here and skip that execution end.
      yield* Effect.logWarning("Declined an OpenCode form T3 Code cannot show.", {
        reason: mapped.unsupported,
      });
      const cancelled = yield* deliver(
        client.session.form.cancel({ sessionID: form.sessionID, formID: form.id }),
      );
      // Cancel stops the asking child's session, not its parent; child sessions have no Stop end to skip.
      const asker = threads.get(form.sessionID) ?? state;
      if (!cancelled) return yield* abandonRequest(asker, "form cancel failed");
      if (asker.subagent === undefined) markUnsettled(asker);
      yield* finishTurn(asker, {
        status: "failed",
        failure: makeProviderFailure({
          message: `OpenCode asked for ${mapped.unsupported}, which T3 Code can't show. The question was declined.`,
          class: "provider_error",
        }),
      });
    });

    const onAsked = Effect.fnUntraced(function* (asked: AskedRequest) {
      const asking = asked.type === "permission" ? asked.request.sessionID : asked.form.sessionID;
      if (strays.has(asking)) {
        return yield* stopStaleRequest(
          asking,
          asked.type === "permission"
            ? { type: "permission", id: asked.request.id }
            : { type: "form", id: asked.form.id },
        );
      }
      const state = ownerOf(asking);
      if (state === undefined) {
        // Off the event lock, so a slow answer cannot hold up other threads.
        yield* Effect.forkIn(releaseRequest(asked), sessionScope);
        return;
      }
      const target = requestTurn(asking);
      if (target !== undefined && !target.turn.awaitingStart) {
        if (asked.type === "permission") return yield* onPermissionAsked(asked.request);
        return yield* onFormCreated(asked.form);
      }
      if (state.unsettled || state.active?.awaitingStart === true) {
        yield* stopStaleRequest(
          asking,
          asked.type === "permission"
            ? { type: "permission", id: asked.request.id }
            : { type: "form", id: asked.form.id },
        );
      }
    });

    const sessionOfEvent = (event: OpenCode2Client.OpenCode2StreamEvent) =>
      event.type === "unreadable.execution.ended" || event.type === "unreadable.execution.started"
        ? event.sessionID
        : event.type === "form.created"
          ? event.data.form.sessionID
          : "sessionID" in event.data && typeof event.data.sessionID === "string"
            ? event.data.sessionID
            : undefined;

    const executionEnd = (type: string) =>
      type === "session.execution.succeeded" ||
      type === "session.execution.failed" ||
      type === "session.execution.interrupted";

    const startCall = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      toolId: string,
    ) {
      const nativeId = `${turn.scope}${toolId}`;
      const call: SubagentCall = {
        nativeId,
        state,
        turn,
        stopped: false,
        ordinal: ordinalOf(turn, nativeId),
        startedAt: yield* DateTime.now,
        prompt: "",
        title: null,
        agent: undefined,
        model: null,
        background: false,
        run: undefined,
        answer: undefined,
        child: undefined,
        status: "running",
        result: null,
        completedAt: null,
      };
      turn.usedSubagents = true;
      state.calls.set(nativeId, call);
      yield* emitSubagent(call);
    });

    const onTurnEvent = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      event: OpenCode2Client.OpenCode2StreamEvent,
    ) {
      // OpenCode sends nothing when a retry goes through; the provider's first output marks it.
      if (
        turn.retry !== undefined &&
        (event.type === "session.text.started" ||
          event.type === "session.reasoning.started" ||
          event.type === "session.tool.input.started")
      ) {
        yield* emitRetry(state, turn, "completed");
        turn.retry = undefined;
      }
      switch (event.type) {
        case "session.text.started":
        case "session.reasoning.started":
        case "session.text.delta":
        case "session.reasoning.delta":
        case "session.text.ended":
        case "session.reasoning.ended": {
          const data = event.data;
          if (turn.recoveredStreams.has(data.assistantMessageID)) return;
          const kind = event.type.startsWith("session.text.") ? "text" : "reasoning";
          return yield* emitText(state, turn, data, kind, (text) =>
            "delta" in data ? text + data.delta : "text" in data ? data.text : text,
          );
        }
        case "session.tool.input.started":
          if (!turn.recoveredStreams.has(event.data.assistantMessageID)) {
            turn.closingText = undefined;
          }
          if (event.data.name === "question") return;
          if (event.data.name === "subagent") return yield* startCall(state, turn, event.data.id);
          turn.tools.set(event.data.id, { name: event.data.name, input: {} });
          turn.startedAt.set(event.data.id, yield* DateTime.now);
          return yield* emitTool(state, turn, event.data.id, "running");
        case "session.tool.called": {
          const call = state.calls.get(`${turn.scope}${event.data.id}`);
          if (call !== undefined) {
            const { input } = event.data;
            call.prompt = stringField(input, "prompt") ?? call.prompt;
            call.title = stringField(input, "description") ?? call.title;
            call.agent = stringField(input, "agent");
            call.model = stringField(input, "model") ?? call.model;
            call.background = input["background"] === true;
            return yield* emitSubagent(call);
          }
          const tool = turn.tools.get(event.data.id);
          if (tool !== undefined) tool.input = event.data.input;
          return yield* emitTool(state, turn, event.data.id, "running");
        }
        case "session.tool.progress": {
          const tool = turn.tools.get(event.data.id);
          // OpenCode ignores a move requested before the job exists, which this event announces.
          if (tool?.name === "shell" || tool?.name === "execute") {
            const { metadata } = event.data;
            const started =
              tool.name === "shell"
                ? tool.input["background"] !== true &&
                  stringField(metadata, "shellID") !== undefined
                : metadata["background"] === true && tool.canBackground !== true;
            if (tool.name === "execute") tool.canBackground = metadata["background"] === true;
            else if (started) tool.canBackground = true;
            if (started) yield* backgroundForSteers(state, turn);
          }
          const call = state.calls.get(`${turn.scope}${event.data.id}`);
          const childId = stringField(event.data.metadata, "sessionID");
          if (call !== undefined && childId !== undefined) yield* attachChild(call, childId);
          return;
        }
        case "session.tool.success": {
          const call = state.calls.get(`${turn.scope}${event.data.id}`);
          if (call !== undefined) {
            const childId = stringField(event.data.metadata, "sessionID");
            if (childId !== undefined) yield* attachChild(call, childId);
            // Background and joined-background calls return at launch; reports settle them.
            if (event.data.metadata?.["status"] === "running") {
              if (call.background) return;
              call.background = true;
              return yield* emitSubagent(call);
            }
            return yield* settleCall(call, "completed", subagentOutput(textOf(event.data.content)));
          }
          const shellId = stringField(event.data.metadata, "shellID");
          const tool = turn.tools.get(event.data.id);
          if (tool !== undefined) tool.canBackground = false;
          if (
            shellId !== undefined &&
            tool?.name === "shell" &&
            event.data.metadata?.["exit"] === undefined &&
            event.data.metadata?.["signal"] === undefined &&
            event.data.metadata?.["timeout"] !== true
          ) {
            const known = shellInfo.get(shellId);
            const ended = endedShells.get(shellId) ?? replaying?.ended.get(shellId);
            const recovered = shells.get(shellId);
            const startedIn = known?.directory ?? replaying?.shellDirectories.get(shellId);
            shells.set(shellId, {
              state,
              directory: startedIn ?? recovered?.directory ?? ended?.directory ?? state.directory,
              directoryUnconfirmed:
                startedIn === undefined && recovered?.directoryUnconfirmed === true,
              turn,
              toolId: event.data.id,
              tool,
              command: stringField(tool.input, "command") ?? "Shell command",
              ...(tool.movedForSteer === true || replaying?.awaited.has(shellId) === true
                ? { awaited: true }
                : {}),
              ...(replaying?.needsUserAction.has(shellId) === true
                ? { needsUserAction: true }
                : {}),
              running: true,
              output: "",
              cursor: 0,
            });
            const tracked = shells.get(shellId)!;
            tracked.running =
              ended === undefined && (known === undefined || known.status === "running");
            const delta = yield* readShellDelta(shellId, !tracked.running);
            yield* emitShell(
              shellId,
              ended?.status ??
                (known === undefined || tracked.running ? "running" : endedShellStatus(known)),
              ended?.exit ?? known?.exit,
            );
            if (tracked.running) yield* emitShellOutputDelta(shellId, delta, true);
            if (!tracked.running) {
              shells.delete(shellId);
              shellInfo.delete(shellId);
              endedShells.delete(shellId);
              if (ended?.provisional === true) rememberBounded(settledShells, shellId, tracked);
            }
            yield* syncRosterAncestors(state);
            return;
          }
          if (shellId !== undefined) {
            shellInfo.delete(shellId);
            endedShells.delete(shellId);
            settledShells.delete(shellId);
          }
          const output = textOf(event.data.content);
          yield* emitTool(state, turn, event.data.id, "completed", {
            output,
            files: event.data.content.flatMap((part) => (part.type === "file" ? [part] : [])),
            metadata: event.data.metadata,
          });
          if (
            ![...state.imageJobs.values()].some(
              (job) => job.turn === turn && job.toolId === event.data.id,
            )
          )
            turn.tools.delete(event.data.id);
          return;
        }
        case "session.tool.failed": {
          const aborted = event.data.error.type === "aborted";
          const call = state.calls.get(`${turn.scope}${event.data.id}`);
          if (call !== undefined) {
            return yield* settleCall(
              call,
              aborted ? "interrupted" : "failed",
              event.data.error.message,
            );
          }
          yield* emitTool(state, turn, event.data.id, aborted ? "interrupted" : "failed", {
            output: event.data.error.message,
            metadata: event.data.metadata,
          });
          turn.tools.delete(event.data.id);
          return;
        }
        case "session.compaction.started":
          turn.compaction = {
            nativeId: `${turn.providerTurn.id}:compaction:${turn.compactions++}`,
            startedAt: yield* DateTime.now,
          };
          return yield* emitCompaction(state, turn, "running");
        case "session.compaction.ended":
          return yield* emitCompaction(state, turn, "completed", event.data.text);
        case "session.compaction.failed":
          return yield* emitCompaction(state, turn, "failed");
        case "session.step.started":
          turn.startedSteps += 1;
          turn.reportedModel = `${event.data.model.providerID}/${event.data.model.id}`;
          turn.models.add(turn.reportedModel);
          return;
        case "session.step.ended":
        case "session.step.failed": {
          const tokens = event.data.tokens;
          if (tokens === undefined) return;
          turn.steps += 1;
          const { input, output, reasoning, cache } = tokens;
          // A step without a model request reports zeros, which are not the context's size.
          if (input + output + reasoning + cache.read + cache.write === 0) return;
          turn.lastStep = tokens;
          turn.usage.input += tokens.input + tokens.cache.read + tokens.cache.write;
          turn.usage.cached += tokens.cache.read;
          turn.usage.cacheWrite += tokens.cache.write;
          turn.usage.output += tokens.output + tokens.reasoning;
          turn.usage.reasoning += tokens.reasoning;
          const stepWindow = windowOf(
            turn.input.runtimePolicy.cwd,
            turn.input.modelSelection.model,
          );
          if (stepWindow === undefined) {
            yield* startModelRefresh(directoryOf(turn.input.runtimePolicy.cwd));
          }
          // A long turn, like a subagent's only one, would otherwise show no context usage until it ends.
          return yield* emitProviderTurn(turn, {
            ...turn.providerTurn,
            tokenUsage: stepTokenUsage(tokens, stepWindow, yield* DateTime.now),
          });
        }
        case "session.retry.scheduled":
          return yield* updateRetry(state, turn, event.data, event.data.at - event.created);
        case "session.execution.started":
          return yield* clearHeldEnd(state, turn);
        case "session.execution.succeeded":
          return yield* endExecution(
            state,
            turn,
            { status: turn.interrupted ? "interrupted" : "completed" },
            { idleID: SessionMessage.ID.fromEvent(event.id), seq: event.durable.seq },
          );
        case "session.execution.interrupted":
          return yield* endExecution(state, turn, { status: "interrupted" });
        case "session.execution.failed":
          return yield* endExecution(
            state,
            turn,
            { status: "failed", failure: executionFailure(event.data.error) },
            { idleID: SessionMessage.ID.fromEvent(event.id), seq: event.durable.seq },
          );
        default:
          return;
      }
    });

    const takeReports = Effect.fnUntraced(function* (state: ThreadState) {
      const delivered = [...state.reports.values()];
      state.reports.clear();
      const call = state.subagent?.call;
      const stopped =
        delivered.length > 0 &&
        state.externalPrompts.size === 0 &&
        // A reused child can read a parked report alongside its new prompt.
        (call === undefined || call.stopped || call.run !== undefined) &&
        delivered.every((entry) => state.stoppedChildren.has(entry.childId));
      // A nested child can report twice when Stop also interrupts its own wake.
      for (const entry of delivered) {
        if (threads.get(entry.childId)?.subagent?.call.stopped !== true) {
          state.stoppedChildren.delete(entry.childId);
        }
      }
      if (stopped) {
        markUnsettled(state);
        yield* client.session
          .interrupt({ sessionID: Session.ID.make(state.sessionId) })
          .pipe(Effect.timeout(INTERRUPT_TIMEOUT), Effect.ignore({ log: true }));
      }
      return { delivered, stopped };
    });

    const onWake = Effect.fnUntraced(function* (state: ThreadState) {
      const { delivered, stopped } = yield* takeReports(state);
      if (stopped) return;
      const route = state.providerThread.appThreadId;
      // History begins at whichever OpenCode queued first: a report or another client's prompt.
      // A prompt leads only this wake, so one dropped undelivered cannot move a later boundary.
      const leading = [...state.externalPrompts].find(([, prompt]) => prompt.leads)?.[0];
      for (const prompt of state.externalPrompts.values()) prompt.leads = false;
      const wake: Wake = {
        messageId:
          route === null
            ? undefined
            : yield* idAllocator.allocate.message({ threadId: route, ordinal: 0 }),
        events: [],
        running: true,
        reports: delivered.map((entry) => entry.report),
        detail: delivered.length === 0 ? null : delivered.map((entry) => entry.text).join("\n\n"),
        dropped: false,
        after: delivered.at(-1)?.inboxId,
        first: leading ?? delivered[0]?.inboxId,
        children: new Set(),
        awaited: new Set(),
        needsUserAction: new Set(),
        shellDirectories: new Map(),
        ended: new Map(),
      };
      state.wakes.push(wake);
      yield* Effect.logInfo("OpenCode started a turn on its own; asking for a continuation.", {
        providerThreadId: state.providerThread.id,
      });
      yield* offerWake(state, wake);
    });

    const imageReport = Effect.fn("OpenCode2Adapter.imageReport")(function* (
      state: ThreadState,
      payload: {
        readonly text: string;
        readonly metadata?: Readonly<Record<string, unknown>> | undefined;
      },
    ) {
      const jobID = stringField(payload.metadata, "jobID");
      const job = jobID === undefined ? undefined : state.imageJobs.get(jobID);
      const outcome = stringField(payload.metadata, "state");
      if (
        job === undefined ||
        (outcome !== "completed" && outcome !== "error" && outcome !== "cancelled")
      )
        return;
      // Native job inventory exposes the stem, while a completion notice names the saved file.
      const saved = /Saved image: (.+) \([^\n]+\)\./.exec(payload.text)?.[1];
      const previewPath =
        saved !== undefined && saved.startsWith(job.path + ".") ? saved : undefined;
      if (
        job.status !== "running" &&
        !(
          job.status === "completed" &&
          outcome === "completed" &&
          !job.previewed &&
          previewPath !== undefined
        )
      )
        return;
      const files: Array<{ uri: string; mime: string }> = [];
      yield* Effect.gen(function* () {
        if (outcome !== "completed" || previewPath === undefined) return;
        const image = yield* (
          connection.external
            ? connection.readImage(previewPath, state.directory)
            : Effect.gen(function* () {
                const mime = OpenCode2Client.imagePreviewMime(paths.extname(previewPath));
                const info = yield* fileSystem.stat(previewPath);
                if (mime === undefined || info.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)
                  return yield* new OpenCode2Client.OpenCode2ImageError({
                    cause: "Unsupported image preview",
                  });
                const bytes = yield* fileSystem.readFile(previewPath);
                if (bytes.byteLength > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)
                  return yield* new OpenCode2Client.OpenCode2ImageError({
                    cause: "Image exceeds preview limit",
                  });
                return {
                  uri: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`,
                  mime,
                };
              })
        ).pipe(Effect.timeout(INVENTORY_TIMEOUT), Effect.option);
        if (Option.isSome(image)) files.push(image.value);
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            // A known outcome must still settle its tool if preview I/O is interrupted.
            job.status = outcome;
            job.previewed ||= files.length > 0;
            job.turn.tools.set(job.toolId, job.tool);
            yield* emitTool(
              state,
              job.turn,
              job.toolId,
              outcome === "completed"
                ? "completed"
                : outcome === "error"
                  ? "failed"
                  : "interrupted",
              { output: payload.text, metadata: undefined, files },
            );
            job.turn.tools.delete(job.toolId);
            yield* syncRosterAncestors(state);
          }),
        ),
      );
    });

    const onReport = Effect.fnUntraced(function* (
      state: ThreadState,
      inboxId: string,
      payload: {
        readonly text: string;
        readonly description?: string | undefined;
        readonly metadata?: Readonly<Record<string, unknown>> | undefined;
      },
    ) {
      if (stringField(payload.metadata, "source") === "codemode") {
        const id = stringField(payload.metadata, "jobID");
        if (id === undefined) return;
        state.scriptJobs.delete(id);
        state.scriptJobSessions.delete(id);
        state.pendingScriptDiscovery?.add(id);
        state.reports.set(inboxId, {
          inboxId,
          childId: id,
          text: payload.text,
          report: {
            kind: "background_task",
            label: "Code Mode script",
            outcome: reportOutcome(stringField(payload.metadata, "state")),
          },
        });
        return;
      }
      if (stringField(payload.metadata, "source") === "shell") {
        const id = stringField(payload.metadata, "shellID");
        if (id !== undefined) state.awaitedShellReports.delete(id);
        const shell = id === undefined ? undefined : shells.get(id);
        if (shell !== undefined && shell.state !== state) return;
        state.reports.set(inboxId, {
          inboxId,
          childId: id ?? inboxId,
          text: payload.text,
          report: {
            kind: "command",
            label: shell?.command ?? payload.description,
            outcome: reportOutcome(stringField(payload.metadata, "state")),
          },
        });
        if (id === undefined) return;
        const known = shellInfo.get(id);
        const directory = known?.directory ?? state.directory;
        const reported = reportedShellEnd(payload.metadata, directory);
        if (shell === undefined) {
          const settled: EndedShell =
            known !== undefined && known.status !== "running"
              ? endedShell(known, directory)
              : reported;
          // A held launch can outlive the bounded map.
          heldLaunch(state, id)?.ended.set(id, settled);
          rememberBounded(endedShells, id, settled);
        }
        if (shell?.stopping !== true) {
          if (shell?.running === true) {
            yield* readShellOutput(id, true).pipe(Effect.ignore({ log: true }));
            shell.running = false;
            yield* emitShell(id, reported.status, reported.exit);
            if (reported.provisional) rememberBounded(settledShells, id, shell);
          }
          shells.delete(id);
          shellInfo.delete(id);
        }
        return;
      }
      if (stringField(payload.metadata, "source") === "experimental_image_generate") {
        return yield* imageReport(state, payload);
      }
      const childId = stringField(payload.metadata, "childID");
      if (stringField(payload.metadata, "source") !== "subagent" || childId === undefined) return;
      strays.delete(childId);
      const open = [...state.calls.values()].filter(
        (candidate) => candidate.child?.sessionId === childId,
      );
      const output = subagentOutput(payload.text);
      const started = open
        .flatMap((candidate) =>
          candidate.run === undefined ? [] : [{ call: candidate, run: candidate.run }],
        )
        .sort((a, b) => a.run - b.run);
      // The report names only the child, and reports arrive in order. So it belongs to the oldest
      // open run, unless that run ended with a different text: then its own report is lost.
      const next = started.find(
        (candidate) => candidate.call.answer === undefined || candidate.call.answer === output,
      );
      const written = next?.call.answer === output ? next.run : undefined;
      const call = written === undefined ? open[0] : next?.call;
      const calls =
        call?.run === undefined
          ? open.slice(0, 1)
          : open.filter((candidate) => candidate.run === call.run);
      const lost = started.flatMap((candidate) =>
        written !== undefined && candidate.run < written ? [candidate.call] : [],
      );
      const outcome = reportOutcome(stringField(payload.metadata, "state"));
      state.reports.set(inboxId, {
        inboxId,
        childId,
        text: payload.text,
        report: {
          kind: "subagent",
          // A failed turn settles its calls before OpenCode reports it.
          label: call?.title ?? payload.description,
          childThreadId: (call?.child ?? threads.get(childId))?.subagent?.appThread.id,
          outcome,
        },
      });
      // A stopped run reports "cancelled", so any other report after a later call is that call's.
      if (outcome !== "cancelled" && threads.get(childId)?.subagent?.call.stopped === false)
        state.stoppedChildren.delete(childId);
      const status = state.stoppedChildren.has(childId)
        ? "interrupted"
        : outcome === "failed"
          ? "failed"
          : outcome === "cancelled"
            ? "cancelled"
            : "completed";
      for (const each of lost) yield* settleCall(each, "completed", each.answer);
      for (const each of calls) yield* settleCall(each, status, output);
    });

    const holderOf = (sessionId: string) => {
      const own = threads.get(sessionId);
      if (own !== undefined) return own.wakes.at(-1)?.running === true ? own : undefined;
      const parent = announced.get(sessionId)?.parentID;
      const holder = parent === undefined ? undefined : threads.get(parent);
      return holder !== undefined && holder.active === undefined && holder.wakes.length > 0
        ? holder
        : undefined;
    };

    // Undelivered steers start another execution owned by this turn; Stop starts nothing.
    const endExecution = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      end: TurnTerminal,
      marker?: ExecutionMarker,
    ) {
      // OpenCode's own run for a background report can end before OpenCode has this turn's message.
      // Commands have no prompt ID to match, and a reconnect can miss the inbox event.
      const inFlight =
        turn.submitting &&
        !turn.promptQueued &&
        !turn.missedEvents &&
        turn.before === undefined &&
        promptOf(turn.providerTurn) !== turn.promptId;
      if ((turn.unsent || inFlight) && !turn.interrupted) return;
      if (end.status === "failed" && marker !== undefined && shouldHoldEnd(state, turn, end)) {
        yield* stopSteerReconciliation(turn);
        turn.heldEnd = { ...end, marker };
        if (streamFailure === undefined) yield* reconcileSteers(state, turn, NEXT_RUN_GRACE);
        return;
      }
      if (end.status === "completed" && shouldHoldTurn(state, turn)) {
        yield* stopSteerReconciliation(turn);
        turn.heldEnd = marker === undefined ? end : { ...end, marker };
        if (streamFailure === undefined) yield* reconcileSteers(state, turn);
        // OpenCode can pause a goal without telling this server, such as another process's
        // restart sweep, so confirm the goal is still active before waiting on it.
        if (goalHoldsTurn(state) && !state.goalRefreshing) yield* refreshGoal(state);
        return;
      }
      yield* finishTurn(state, end);
    });

    const endIfSettled = (state: ThreadState, turn: ActiveTurn) =>
      turn.heldEnd !== undefined && !shouldHoldEnd(state, turn, turn.heldEnd)
        ? finishTurn(state, turn.interrupted ? { status: "interrupted" } : turn.heldEnd)
        : Effect.void;

    const checkSteerSettlement = Effect.fn("OpenCode2Adapter.checkSteerSettlement")(function* (
      sessionID: Session.ID,
      idleID: SessionMessage.ID,
      outcome: "succeeded" | "failed",
      boundary: string | null | undefined,
      steers: ReadonlyMap<string, boolean>,
      stranded: ReadonlySet<string>,
    ) {
      const inbox = yield* client.session.inbox.list({ sessionID });
      const admittedIds = inbox.flatMap((item) => (steers.has(item.id) ? [item.id] : []));
      if (admittedIds.length > 0) return { status: "pending", admittedIds, unread: true } as const;
      const delivered = new Set<string>();
      const settled: string[] = [];
      const unknown = new Set<string>();
      for (const [id, accepted] of steers) {
        if (accepted) settled.push(id);
        else unknown.add(id);
      }
      let foundIdle = false;
      yield* OpenCode2Client.paginate(
        { sessionID, order: "desc" as const, limit: 50 },
        client.message.list,
      ).pipe(
        Stream.filter(
          (message) =>
            message.type === "idle" || message.type === "user" || message.type === "assistant",
        ),
        Stream.takeWhile((message) => message.id !== boundary),
        Stream.runForEachWhile((message) =>
          Effect.sync(() => {
            if (!foundIdle) {
              // OpenCode derives the idle message ID from the terminal event ID.
              foundIdle =
                message.type === "idle" && message.id === idleID && message.outcome === outcome;
            } else if (message.type === "user" && steers.has(message.id)) {
              delivered.add(message.id);
              if (unknown.delete(message.id)) settled.push(message.id);
            }
            // A message newer than the idle belongs to another execution, whose events settle the turn.
            return foundIdle && delivered.size < steers.size;
          }),
        ),
      );
      if (!foundIdle) return { status: "unconfirmed" } as const;
      // A lost submission may never have arrived, so its absence proves nothing worth waiting for.
      return Array.from(unknown).some((id) => !stranded.has(id))
        ? ({ status: "pending", admittedIds: settled, unread: false } as const)
        : ({ status: "confirmed", settled, delivered } as const);
    });

    const sentSteers = (turn: ActiveTurn) => {
      const steers = new Map<string, boolean>();
      for (const [id, steer] of turn.steers) {
        if (steer.status !== "preparing") steers.set(id, steer.status === "accepted");
      }
      return steers;
    };

    const reconcileSteers = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      delay?: Duration.Input,
    ): Effect.fn.Return<void> {
      const end = turn.heldEnd;
      if (end?.marker === undefined || turn.steerReconciliation !== undefined) return;
      const starts = state.starts;
      let steers = sentSteers(turn);
      if (steers.size === 0) return;
      const boundary =
        turn.before !== undefined ? turn.before : (turn.promptId ?? promptOf(turn.providerTurn));
      const current = () =>
        streamFailure === undefined &&
        state.active === turn &&
        turn.heldEnd === end &&
        state.starts === starts;
      let loggedFailure: string | undefined;
      const { idleID } = end.marker;
      const reconcile = Effect.gen(function* () {
        steers = sentSteers(turn);
        if (steers.size === 0) return { status: "unconfirmed" } as const;
        const failed = end.status === "failed";
        // OpenCode keeps a session active from a failed run into the next, so an idle one has no next.
        if (failed && state.sessionId in (yield* client.session.active())) {
          return { status: "pending", admittedIds: [], unread: false } as const;
        }
        const result = yield* checkSteerSettlement(
          Session.ID.make(state.sessionId),
          idleID,
          failed ? "failed" : "succeeded",
          boundary,
          steers,
          state.strandedSteers,
        );
        return failed && result.status !== "confirmed" ? ({ status: "idle" } as const) : result;
      }).pipe(
        Effect.timeout(ACTIVE_CHECK_TIMEOUT),
        Effect.tapError((error) => {
          if (loggedFailure === error._tag) return Effect.void;
          loggedFailure = error._tag;
          return Effect.logWarning("Could not verify OpenCode steer delivery.").pipe(
            Effect.annotateLogs({ errorTag: error._tag }),
          );
        }),
        // oxlint-disable-next-line t3code/no-unbounded-retry -- a new execution, Stop, or the turn's end interrupts this fiber
        Effect.retry({
          schedule: RECOVERY_BACKOFF,
          while: (error) =>
            error._tag !== "SessionNotFoundError" && !isPermanentRecoveryError(error),
        }),
        Effect.flatMap(
          Effect.fnUntraced(function* (result) {
            if (result.status !== "pending") return result;
            return yield* Effect.gen(function* () {
              if (!current()) return result;
              for (const id of result.admittedIds) yield* acceptSteer(state, turn, id);
              if (
                !result.unread ||
                turn.serverExits === serverExits ||
                awaitsNewSteer(state, turn)
              ) {
                return result;
              }
              // finishTurn interrupts the reconciliation it finds, which is this fiber.
              turn.steerReconciliation = undefined;
              yield* finishTurn(state, { status: "interrupted" });
              return { status: "unconfirmed" } as const;
            }).pipe(lock.withPermit);
          }),
        ),
        Effect.repeat({
          schedule: RECOVERY_BACKOFF,
          until: (result) => result.status !== "pending",
        }),
        Effect.result,
        Effect.flatMap((result) =>
          lock.withPermit(
            Effect.gen(function* () {
              turn.steerReconciliation = undefined;
              if (!current()) return;
              if (Result.isFailure(result)) {
                if (result.failure._tag === "SessionNotFoundError") {
                  yield* finishTurn(
                    state,
                    end.status === "failed" ? end : { status: "interrupted" },
                    "broken",
                  );
                } else if (end.status === "failed") yield* finishTurn(state, end);
                return;
              }
              if (result.success.status === "idle") return yield* finishTurn(state, end);
              if (result.success.status === "confirmed") {
                for (const id of result.success.settled)
                  yield* settleSteer(state, turn, id, result.success.delivered.has(id));
                yield* endIfSettled(state, turn);
              }
              for (const [id, accepted] of sentSteers(turn)) {
                if (steers.get(id) !== accepted) {
                  return yield* reconcileSteers(state, turn);
                }
              }
            }),
          ),
        ),
      );
      turn.steerReconciliation = yield* Effect.forkIn(
        delay === undefined ? reconcile : reconcile.pipe(Effect.delay(delay)),
        sessionScope,
      );
    });

    const acceptSteer = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      inboxID: string,
    ) {
      const steer = turn.steers.get(inboxID);
      if (state.active !== turn || steer === undefined || steer.status === "accepted") return;
      steer.status = "accepted";
      state.strandedSteers.delete(inboxID);
      yield* backgroundForSteers(state, turn);
      yield* Deferred.succeed(steer.admitted, undefined);
      if (turn.heldEnd?.marker !== undefined && streamFailure === undefined) {
        yield* reconcileSteers(state, turn);
      }
    });

    // Holds a goal turn until OpenCode's goal is read again; a failed read releases it.
    const refreshGoal = Effect.fnUntraced(function* (state: ThreadState) {
      state.goalFresh = false;
      state.goalRefreshing = true;
      state.goalRevision += 1;
      const revision = state.goalRevision;
      yield* Effect.forkIn(
        readGoal(state).pipe(
          Effect.timeout(INVENTORY_TIMEOUT),
          Effect.catch(() =>
            Effect.logWarning("Could not refresh OpenCode goal state.").pipe(Effect.as(false)),
          ),
          Effect.flatMap((applied) =>
            lock.withPermit(
              Effect.gen(function* () {
                if (state.goalRevision === revision) state.goalRefreshing = false;
                // A newer goal event or a reconnect's read owns settlement now.
                else if (!applied) return;
                if (state.active !== undefined) yield* endIfSettled(state, state.active);
              }),
            ),
          ),
        ),
        sessionScope,
      );
    });

    const handleEvent = Effect.fnUntraced(function* (event: OpenCode2Client.OpenCode2StreamEvent) {
      if (event.type === "mcp.status.changed") {
        for (const { mcp } of threads.values()) {
          if (mcp?.name !== event.data.server) continue;
          if (mcp.connected) mcp.connected = false;
          if (mcp.statusChanged !== undefined)
            yield* Deferred.succeed(mcp.statusChanged, undefined);
        }
        return;
      }
      if (event.type === "model.updated") {
        const target = event.location?.directory;
        if (target === undefined) {
          for (const directory of modelDirectories.values()) {
            yield* startModelRefresh(directory, true);
          }
        } else {
          const directory = modelDirectories.get(directoryKey(target));
          if (directory !== undefined) yield* startModelRefresh(directory, true);
        }
        return;
      }
      if (event.type === "shell.created") {
        const sessionId = stringField(event.data.info.metadata, "sessionID");
        const strayCaller = sessionId === undefined ? undefined : activeStrayCaller(sessionId);
        const owner = strayCaller ?? (sessionId === undefined ? undefined : ownerOf(sessionId));
        if (sessionId !== undefined && owner !== undefined) {
          const root = rootOf(owner);
          const stopAhead =
            strayCaller !== undefined ||
            (owner.active === undefined &&
              root.active === undefined &&
              root.unsettled &&
              root.stoppedEndAhead &&
              root.stopChildrenAhead);
          if (stopAhead) {
            const shellId = event.data.info.id;
            shellInfo.set(shellId, {
              ...event.data.info,
              directory: event.location?.directory,
            });
            if (shellInfo.size > 128) shellInfo.delete(shellInfo.keys().next().value!);
            if (
              !owner.stoppedChildren.has(shellId) &&
              !root.stoppedChildren.has(shellId) &&
              !shells.has(shellId)
            ) {
              const directory = event.location?.directory ?? owner.directory;
              const appOwner = root.providerThread.appThreadId;
              const tracked: TrackedShell = {
                state: owner,
                directory,
                directoryUnconfirmed: false,
                recoveredRunId:
                  owner.providerThread.lastRunOrdinal === null
                    ? null
                    : idAllocator.derive.run({
                        threadId: owner.providerThread.appThreadId ?? input.threadId,
                        ordinal: owner.providerThread.lastRunOrdinal,
                      }),
                command: event.data.info.command,
                awaited: false,
                running: true,
                stopping: true,
                output: "",
                cursor: 0,
                unplaced: true,
              };
              shells.set(shellId, tracked);
              yield* Effect.gen(function* () {
                if (!ownedBy(root.sessionId, appOwner)) {
                  yield* lock.withPermit(
                    Effect.sync(() => {
                      if (shells.get(shellId) === tracked && tracked.unplaced === true) {
                        shells.delete(shellId);
                      }
                    }),
                  );
                  return;
                }
                const removed = yield* client.shell
                  .remove({ id: Shell.ID.make(shellId), location: { directory } })
                  .pipe(Effect.timeout(INVENTORY_TIMEOUT), Effect.exit);
                yield* lock.withPermit(
                  Effect.gen(function* () {
                    if (shells.get(shellId) !== tracked || !tracked.running) return;
                    tracked.stopping = false;
                    if (Exit.isSuccess(removed)) {
                      tracked.running = false;
                      owner.stoppedChildren.add(shellId);
                      root.stoppedChildren.add(shellId);
                      if (tracked.unplaced !== true) yield* emitShell(shellId, "interrupted");
                      shells.delete(shellId);
                      shellInfo.delete(shellId);
                      yield* syncRosterAncestors(owner);
                      return;
                    }
                    yield* Effect.logWarning("Could not stop an OpenCode shell.", removed.cause);
                    const latest = shellInfo.get(shellId);
                    if (latest !== undefined && latest.status !== "running") {
                      tracked.ended = {
                        directory,
                        status:
                          latest.status === "killed"
                            ? "interrupted"
                            : latest.status === "exited" &&
                                latest.exit !== undefined &&
                                latest.exit !== 0
                              ? "failed"
                              : "completed",
                        ...(latest.exit === undefined ? {} : { exit: latest.exit }),
                      };
                    }
                    if (root.active === undefined && root.publishedBackgroundWork === undefined) {
                      root.sessionScopedBackground = true;
                    }
                    yield* placeShell(shellId, tracked);
                    yield* syncRosterAncestors(owner);
                  }),
                );
              }).pipe(Effect.forkIn(sessionScope));
            }
            return;
          }
          // A queued launch can outlive both the bounded shell cache and its completion report.
          if (event.location !== undefined) {
            holderOf(sessionId)
              ?.wakes.at(-1)
              ?.shellDirectories.set(event.data.info.id, event.location.directory);
          }
          shellInfo.set(event.data.info.id, {
            ...event.data.info,
            directory: event.location?.directory,
          });
          if (shellInfo.size > 128) shellInfo.delete(shellInfo.keys().next().value!);
        }
        return;
      }
      if (event.type === "shell.exited" || event.type === "shell.deleted") {
        const known = shellInfo.get(event.data.id);
        if (known !== undefined)
          shellInfo.set(event.data.id, {
            ...known,
            status: event.type === "shell.deleted" ? "killed" : event.data.status,
            exit: "exit" in event.data ? event.data.exit : undefined,
          });
        const settled = settledShells.get(event.data.id);
        settledShells.delete(event.data.id);
        if (event.type === "shell.exited") {
          const { id, exit } = event.data;
          const status = endedShellStatus(event.data);
          const ended = endedShells.get(id);
          if (ended?.provisional === true)
            endedShells.set(id, {
              directory: ended.directory,
              status,
              ...(exit === undefined ? {} : { exit }),
            });
          if (settled !== undefined && threads.get(settled.state.sessionId) === settled.state)
            yield* emitShell(id, status, exit, settled);
        }
        const shell = shells.get(event.data.id);
        if (shell === undefined || !shell.running || shell.stopping === true) return;
        if (event.type === "shell.exited")
          yield* readShellOutput(event.data.id, true).pipe(Effect.ignore({ log: true }));
        shell.running = false;
        yield* emitShell(
          event.data.id,
          event.type === "shell.deleted" ? "interrupted" : endedShellStatus(event.data),
          "exit" in event.data ? event.data.exit : undefined,
        );
        shells.delete(event.data.id);
        shellInfo.delete(event.data.id);
        if (shell.state.subagent !== undefined) yield* awaitShellReport(shell.state, event.data.id);
        yield* syncRosterAncestors(shell.state);
        return;
      }
      if (event.type === "session.moved") {
        const state = threads.get(event.data.sessionID);
        if (state !== undefined) {
          state.directory = event.data.location.directory;
          state.directoryInvalidation = undefined;
        }
        return;
      }
      if (event.type === "session.compaction.ended") {
        threads.get(event.data.sessionID)?.deliveredAppNotes.clear();
      }
      const sessionId = sessionOfEvent(event);
      const cleared = sessionId === undefined ? undefined : clearing.get(sessionId);
      if (cleared !== undefined) {
        if (event.type === "unreadable.execution.ended" || executionEnd(event.type)) {
          return yield* Deferred.succeed(cleared, undefined);
        }
        if (
          event.type === "session.execution.started" ||
          event.type === "unreadable.execution.started"
        ) {
          return;
        }
      }
      if (sessionId !== undefined) {
        if (
          event.type === "session.execution.started" ||
          event.type === "unreadable.execution.started"
        ) {
          // Executions are serial: a second start proves the unsettled run lost its end.
          const state = threads.get(sessionId);
          if (state !== undefined) {
            state.starts += 1;
            state.lateStart = !state.unsettledStarted;
            if (state.unsettledStarted) clearUnsettled(state);
            state.unsettledStarted = true;
          }
          busy.add(sessionId);
          const commandStart = commandStarts.get(sessionId);
          if (commandStart !== undefined) yield* Deferred.succeed(commandStart, undefined);
        } else if (event.type === "unreadable.execution.ended" || executionEnd(event.type)) {
          busy.delete(sessionId);
          const state = threads.get(sessionId);
          if (state !== undefined) state.unsettledStarted = true;
        }
      }
      if (event.type === "session.created" && event.data.parentID !== undefined) {
        const parentId = event.data.parentID;
        const strayCaller = activeStrayCaller(parentId);
        if (strayCaller !== undefined) {
          const root = rootOf(strayCaller);
          if (!strays.has(event.data.sessionID) && !retiredStrays.has(event.data.sessionID)) {
            strayCaller.stoppedChildren.add(event.data.sessionID);
            root.stoppedChildren.add(event.data.sessionID);
            strays.set(event.data.sessionID, strayCaller);
            yield* Effect.forkIn(stopStrays(root), sessionScope);
          }
          return;
        }
        const owner = ownerOf(parentId);
        if (owner !== undefined) {
          const root = rootOf(owner);
          if (
            owner.active === undefined &&
            root.active === undefined &&
            root.unsettled &&
            root.stoppedEndAhead &&
            root.stopChildrenAhead
          ) {
            if (
              owner.stoppedChildren.has(event.data.sessionID) ||
              root.stoppedChildren.has(event.data.sessionID) ||
              strays.has(event.data.sessionID)
            ) {
              return;
            }
            owner.stoppedChildren.add(event.data.sessionID);
            root.stoppedChildren.add(event.data.sessionID);
            strays.set(event.data.sessionID, owner);
            yield* Effect.forkIn(stopStrays(root), sessionScope);
            return;
          }
          childOwners.set(event.data.sessionID, owner);
          announced.set(event.data.sessionID, event.data);
          holderOf(event.data.parentID)?.wakes.at(-1)?.children.add(event.data.sessionID);
          // Not left to attachChild, which a held wake delays. OpenCode usually builds step 1
          // first, so this reaches step 2 onward.
          yield* writeSubagentInstructions(event.data.sessionID, owner);
        }
        return;
      }
      const holder = sessionId === undefined ? undefined : holderOf(sessionId);
      const held = holder?.wakes.at(-1);
      if (holder !== undefined && held !== undefined) {
        held.events.push(event);
        if (
          sessionId === holder.sessionId &&
          (event.type === "unreadable.execution.ended" || executionEnd(event.type))
        ) {
          held.running = false;
        }
        return;
      }
      return yield* route(event, sessionId);
    });

    const route = Effect.fnUntraced(function* (
      event: OpenCode2Client.OpenCode2StreamEvent,
      sessionId: string | undefined,
      held = false,
    ) {
      const ended =
        !held && (event.type === "unreadable.execution.ended" || executionEnd(event.type))
          ? threads.get(sessionId ?? "")
          : undefined;
      if (ended?.unsettled === true) {
        clearUnsettled(ended);
        return;
      }
      if (event.type === "unreadable.execution.started") {
        const state = threads.get(event.sessionID);
        const turn = state?.active;
        if (state !== undefined && turn !== undefined) {
          turn.awaitingStart = false;
          return yield* clearHeldEnd(state, turn);
        }
      }
      if (event.type === "unreadable.execution.ended") {
        const state = threads.get(event.sessionID);
        const turn = state?.active;
        if (state === undefined || turn === undefined || turn.awaitingStart) return;
        return yield* endExecution(
          state,
          turn,
          event.executionType === "session.execution.succeeded"
            ? { status: turn.interrupted ? "interrupted" : "completed" }
            : event.executionType === "session.execution.interrupted"
              ? { status: "interrupted" }
              : {
                  status: "failed",
                  failure: makeProviderFailure({
                    message: "OpenCode ended the turn with an error this version cannot read.",
                    class: "provider_error",
                  }),
                },
          event.eventID === undefined
            ? undefined
            : { idleID: SessionMessage.ID.fromEvent(event.eventID) },
        );
      }
      if (event.type === "permission.asked") {
        return yield* onAsked({ type: "permission", request: event.data });
      }
      if (event.type === "form.created")
        return yield* onAsked({ type: "form", form: event.data.form });
      if (
        event.type === "permission.replied" ||
        event.type === "form.replied" ||
        event.type === "form.cancelled"
      ) {
        const nativeId = event.type === "permission.replied" ? event.data.requestID : event.data.id;
        const entry = [...pending.values()].find((candidate) => candidate.native.id === nativeId);
        if (entry === undefined || entry.answering) return;
        const answered =
          event.type === "form.replied" ||
          (event.type === "permission.replied" && event.data.reply !== "reject");
        return yield* settleRequest(entry, answered ? "resolved" : "cancelled");
      }
      if (sessionId === undefined) return;
      const state = threads.get(sessionId);
      if (state === undefined) return;
      if (event.type === "rpc.opencode.goal.changed") {
        if (!supportsNativeGoals()) return;
        const goal = yield* decodeGoal(event.data["goal"]).pipe(Effect.result);
        if (goal._tag === "Failure") {
          yield* Effect.logWarning(
            "Could not decode an OpenCode goal update; refreshing its state.",
          );
          return yield* refreshGoal(state);
        }
        yield* updateGoal(state, goal.success);
        if (state.active !== undefined) yield* endIfSettled(state, state.active);
        return;
      }
      if (event.type === "session.model.selected" || event.type === "session.step.started") {
        if (event.type === "session.model.selected") state.model = event.data.model;
        const providerThread = withReportedModel(state.providerThread, event.data.model);
        if (providerThread !== state.providerThread) {
          state.providerThread = { ...providerThread, updatedAt: yield* DateTime.now };
          yield* emitProviderThread(state);
        }
        const model = `${event.data.model.providerID}/${event.data.model.id}`;
        for (const call of callsAttachedTo(state)) {
          if (call.model === model) continue;
          call.model = model;
          yield* emitSubagent(call);
        }
      }
      if (event.type === "session.inbox.enqueued") {
        if (state.active?.promptId === event.data.inboxID) {
          state.active.promptQueued = true;
          state.active.unsent = false;
          // Requests arrive in order closely enough that an older cut-off send is not still on its way.
          state.abortedSends.clear();
        } else if (state.abortedSends.has(event.data.inboxID)) {
          state.abortedSends.set(event.data.inboxID, true);
        }
      }
      if (
        event.type === "session.inbox.enqueued" &&
        state.subagent !== undefined &&
        state.active === undefined
      ) {
        state.subagent.queued ??= event.data.inboxID;
      }
      if (event.type === "session.inbox.enqueued" && event.data.item.type === "synthetic") {
        return yield* onReport(state, event.data.inboxID, event.data.item.payload);
      }
      if (event.type === "session.inbox.enqueued" && state.active?.steers.has(event.data.inboxID)) {
        return yield* acceptSteer(state, state.active, event.data.inboxID);
      }
      if (event.type === "session.inbox.cancelled" || event.type === "session.inbox.delivered") {
        const report = state.reports.get(event.data.inboxID);
        state.reports.delete(event.data.inboxID);
        if (event.type === "session.inbox.cancelled") state.abortedSends.delete(event.data.inboxID);
        const external = state.externalPrompts.get(event.data.inboxID);
        state.externalPrompts.delete(event.data.inboxID);
        const turn = state.active;
        if (
          event.type === "session.inbox.delivered" &&
          turn !== undefined &&
          (event.data.inboxID === turn.promptId ||
            turn.steers.has(event.data.inboxID) ||
            external !== undefined ||
            report !== undefined)
        ) {
          startHistoryAt(turn, event.data.inboxID);
        }
        if (turn?.steers.has(event.data.inboxID)) {
          if (
            turn.heldEnd === undefined ||
            event.type === "session.inbox.cancelled" ||
            (turn.heldEnd.marker?.seq !== undefined && event.durable.seq < turn.heldEnd.marker.seq)
          ) {
            yield* settleSteer(
              state,
              turn,
              event.data.inboxID,
              event.type === "session.inbox.delivered",
              turn.heldEnd === undefined,
            );
            yield* endIfSettled(state, turn);
          }
        } else if (
          event.type === "session.inbox.delivered" &&
          external !== undefined &&
          turn !== undefined
        ) {
          yield* emitExternalPrompt(state, turn, event.data.inboxID, external.text);
        } else if (
          event.type === "session.inbox.delivered" &&
          report !== undefined &&
          turn !== undefined
        ) {
          yield* emitDeliveredReport(state, turn, event.data.inboxID, report.report);
        }
        return;
      }
      // No T3 turn existed while a wake held these, so its user items came from another client.
      if (
        event.type === "session.inbox.enqueued" &&
        event.data.item.type === "user" &&
        (state.active === undefined || (held && state.subagent === undefined))
      ) {
        const text = event.data.item.payload.text;
        if (state.subagent !== undefined) state.subagent.prompt ??= text;
        // T3's own prompts can be admitted after a failed submit ended their turn.
        else if (!isOwnPrompt(event.data.inboxID)) {
          state.externalPrompts.set(event.data.inboxID, {
            text,
            leads: !held && state.reports.size === 0,
          });
        }
        return;
      }
      const started =
        event.type === "session.execution.started" || event.type === "unreadable.execution.started";
      const stoppedSends = started
        ? [...state.abortedSends].filter(([, queued]) => queued).map(([id]) => id)
        : [];
      if (stoppedSends.length > 0) {
        for (const id of stoppedSends) state.abortedSends.delete(id);
        // Stop already ended this prompt's turn, so its run is stopped instead of offered as a continuation.
        if (state.active === undefined) {
          markUnsettled(state);
          yield* client.session
            .interrupt({ sessionID: Session.ID.make(state.sessionId) })
            .pipe(
              Effect.timeout(INTERRUPT_TIMEOUT),
              Effect.ignore({ log: true }),
              Effect.forkIn(sessionScope),
            );
          return;
        }
      }
      if (state.subagent !== undefined && state.active === undefined && started) {
        if ((yield* takeReports(state)).stopped) {
          // Interrupting this wake also sends a cancellation report to the next parent.
          state.subagent.call.state.stoppedChildren.add(state.sessionId);
          state.subagent.queued = undefined;
          return;
        }
        return yield* startChildTurn(state);
      }
      const turn = state.active;
      if (turn === undefined) {
        if (started && state.unsettled && state.stoppedEndAhead) return;
        if (started && state.subagent === undefined) return yield* onWake(state);
        return;
      }
      if (turn.awaitingStart) {
        if (event.type === "session.execution.started") turn.awaitingStart = false;
        return;
      }
      return yield* onTurnEvent(state, turn, event);
    });

    // Terminal events are volatile; reconnects lose events and restarted servers cannot end lost executions.
    let streamFailure: string | undefined;
    /** While reconnecting: the new stream is open, so nothing OpenCode does from here on is missed. */
    let resubscribed = false;
    let reconnected = yield* Deferred.make<void>();
    /** Turns being set up fail without the stream, so none may meet a pause before a reconnect. */
    const startingTurns = new Set<ProviderAdapter.ProviderAdapterTurnInput>();
    /** Ends a pause already under way. */
    let turnWaiting = yield* Deferred.make<void>();
    const emitLost = Effect.fnUntraced(function* (state: ThreadState) {
      const lost = state.lostTasks.splice(0);
      if (lost.length === 0) return;
      yield* emit({
        type: "background_work.lost",
        driver,
        threadId: state.providerThread.appThreadId ?? input.threadId,
        providerThreadId: state.providerThread.id,
        tasks: lost,
      });
      yield* syncRoster(state);
    });

    const failAll = Effect.fnUntraced(function* (message: string) {
      streamFailure = message;
      yield* Deferred.succeed(reconnected, undefined);
      for (const state of threads.values()) {
        const failure = makeProviderFailure({ message, class: "transport_error" });
        yield* finishTurn(state, { status: "failed", failure }, "broken");
      }
      pendingChildScripts.clear();
      for (const state of threads.values()) {
        state.stopDuringReconnect = 0;
        delete state.stopDuringReconnectOwner;
        for (const call of runningCalls(state)) yield* settleCall(call, "failed");
        state.scriptJobs.clear();
        state.scriptJobSessions.clear();
        delete state.pendingScriptDiscovery;
        for (const [jobID, job] of state.imageJobs) {
          if (job.status !== "running") continue;
          yield* imageReport(state, { text: message, metadata: { jobID, state: "error" } });
        }
        for (const wake of state.wakes.splice(0)) wake.dropped = true;
        state.reports.clear();
        yield* syncRosterAncestors(state);
        yield* emitLost(state);
      }
      yield* setSessionStatus("error", message);
      yield* Queue.end(events);
    });
    /** Tracks a launch the stream missed. False leaves the call to its own result. */
    const recoverLaunch = Effect.fn("OpenCode2Adapter.recoverLaunch")(function* (
      state: ThreadState,
      turn: ActiveTurn,
      toolId: string,
      tool: { name: string; input: Record<string, unknown> },
      id: string,
      report: Readonly<Record<string, unknown>> | undefined,
    ) {
      const tracked = shells.get(id);
      if (tracked !== undefined && tracked.unplaced !== true) return false;
      if (report === undefined && compareSemverVersions(connection.version, "2.2.1") < 0)
        return false;
      const startedIn = shellInfo.get(id)?.directory;
      const shell: TrackedShell = tracked ?? {
        state,
        directory: startedIn ?? state.directory,
        directoryUnconfirmed: startedIn === undefined && state.directoryInvalidation !== undefined,
        command: stringField(tool.input, "command") ?? "Shell command",
        running: true,
        output: "",
        cursor: 0,
      };
      shell.turn = turn;
      shell.toolId = toolId;
      shell.tool = tool;
      shells.set(id, shell);
      if (tracked === undefined || report !== undefined) {
        const reported =
          report === undefined ? undefined : reportedShellEnd(report, shell.directory);
        shell.ended = yield* lookupShellEnd(id, shell, reported).pipe(
          // The lookup leaves the directory unconfirmed when OpenCode no longer has the shell.
          Effect.tap((ended) =>
            shell.directoryUnconfirmed === true
              ? Effect.void
              : readShellDelta(id, ended !== undefined),
          ),
          Effect.catch((cause) =>
            Effect.logWarning("Could not look up an OpenCode shell.", cause).pipe(
              Effect.map(() => {
                shell.unconfirmed = reported === undefined;
                return reported;
              }),
            ),
          ),
        );
      }
      yield* placeShell(id, shell);
      yield* syncRosterAncestors(state);
      return true;
    });

    const backfill = Effect.fnUntraced(function* (
      sessionId: string,
      state: ThreadState,
      running: boolean,
      discovered?: {
        readonly children: Map<string, ThreadState>;
        readonly shells: Set<ThreadState>;
      },
    ) {
      const turn = state.active;
      if (turn === undefined) return undefined;
      const promptId = turn.promptId ?? promptOf(turn.providerTurn);
      const { before } = turn;
      if (promptId === undefined && before === undefined) return undefined;
      const start = before !== undefined ? before : promptId;
      const read = yield* OpenCode2Client.paginate(
        { sessionID: Session.ID.make(sessionId), order: "desc" as const, limit: 50 },
        client.message.list,
      ).pipe(
        Stream.takeUntil((message) => message.id === start),
        Stream.runCollect,
        Effect.catchTags({ SessionNotFoundError: () => Effect.succeed(null) }),
      );
      return yield* lock.withPermit(
        Effect.gen(function* () {
          if (read === null)
            return state.active === turn ? { outcome: "missing" as const } : undefined;
          // Without this turn's start in history, all retrieved turns are older.
          const found = start === null || read.at(-1)?.id === start;
          if (!found) return undefined;
          const recent = before !== undefined && before !== null ? read.slice(0, -1) : read;
          if (state.active !== turn) {
            const root = rootOf(state);
            if (discovered !== undefined && root.stopDuringReconnect > 0) {
              for (const message of recent) {
                if (message.type !== "assistant") continue;
                for (const part of message.content) {
                  if (part.type !== "tool") continue;
                  if (
                    part.name === "subagent" &&
                    (part.state.status === "running" ||
                      (part.state.status === "completed" &&
                        part.state.metadata?.["status"] === "running"))
                  ) {
                    const childId = stringField(part.state.metadata, "sessionID");
                    if (childId !== undefined) discovered.children.set(childId, state);
                  } else if (part.name === "shell" && part.state.status === "completed") {
                    const launched = launchedShellId(part.state.metadata);
                    if (launched !== undefined && !shells.has(launched)) {
                      discovered.shells.add(state);
                    }
                  } else if (
                    part.name === "execute" &&
                    part.state.status === "completed" &&
                    stringField(part.state.metadata, "jobID") !== undefined
                  ) {
                    state.pendingScriptDiscovery ??= new Set();
                  }
                }
              }
            }
            return undefined;
          }
          const idle = recent.find((message) => message.type === "idle");
          // Another run followed the failed one, and its answer is replayed below.
          if (running || (idle !== undefined && idle.id !== turn.heldEnd?.marker?.idleID)) {
            yield* reportHeldFailure(state, turn);
          }
          const assistant = recent.find((message) => message.type === "assistant");
          if (assistant !== undefined) {
            turn.reportedModel = `${assistant.model.providerID}/${assistant.model.id}`;
          }
          if (assistant?.retry !== undefined) {
            // Snapshots omit when the retry was scheduled, so only its remaining delay is known.
            yield* updateRetry(
              state,
              turn,
              assistant.retry,
              DateTime.toEpochMillis(assistant.retry.at) -
                DateTime.toEpochMillis(yield* DateTime.now),
            );
          } else if (
            turn.retry !== undefined &&
            assistant !== undefined &&
            assistant.error === undefined &&
            assistant.content.length > 0
          ) {
            yield* emitRetry(state, turn, "completed");
            turn.retry = undefined;
          }
          // A steer read before output already shown must not move below it.
          const shown = turn.steers.size === 0 ? [] : [...turn.ordinals.keys()];
          const lastShown = recent.find(
            (message) =>
              message.type === "assistant" &&
              shown.some(
                (id) =>
                  id.startsWith(`${message.id}:`) ||
                  message.content.some(
                    (part) => part.type === "tool" && id === `${turn.scope}${part.id}`,
                  ),
              ),
          );
          let answered = lastShown !== undefined;
          const shellReports = new Map(
            recent.flatMap((message) => {
              if (
                message.type !== "synthetic" ||
                stringField(message.metadata, "source") !== "shell"
              )
                return [];
              const id = stringField(message.metadata, "shellID");
              return id === undefined ? [] : [[id, message.metadata] as const];
            }),
          );
          // Settled items predate the gap, so skipping one restores what it and later items had set.
          const { answer, closingText } = turn;
          const skipSettled = () => {
            turn.answer = answer;
            turn.closingText = closingText;
          };
          for (const message of recent.toReversed()) {
            if (state.active !== turn) break;
            if (message === lastShown) answered = false;
            if (message.type === "user") {
              yield* settleSteer(state, turn, message.id, true, !answered);
              continue;
            }
            if (message.type !== "assistant") continue;
            // OpenCode retries a step that failed before any output under the same message ID.
            if (message.time.streamed !== undefined && message.content.length > 0) {
              turn.recoveredStreams.add(message.id);
            }
            const ordinals = { text: 0, reasoning: 0 };
            for (const [index, part] of message.content.entries()) {
              if (part.type === "text" || part.type === "reasoning") {
                const block = { assistantMessageID: message.id, ordinal: ordinals[part.type]++ };
                const nativeId = `${message.id}:${part.type}:${block.ordinal}`;
                if (turn.ordinals.has(nativeId) && !turn.texts.has(nativeId)) {
                  skipSettled();
                  continue;
                }
                // OpenCode saves a block's text only when the block ends, and several can be open at
                // once, so one without saved text stays open and keeps the text that already arrived.
                const open =
                  part.text === "" ||
                  (message.time.streamed === undefined && index === message.content.length - 1);
                yield* emitText(
                  state,
                  turn,
                  block,
                  part.type,
                  (text) => (open && !part.text.startsWith(text) ? text : part.text),
                  !open,
                );
                continue;
              }
              if (part.type !== "tool") continue;
              turn.closingText = undefined;
              if (part.name === "question") continue;
              // Background shell launches record as completed in history while the shell still runs.
              if (
                [...shells.values()].some(
                  (shell) => shell.running && shell.turn === turn && shell.toolId === part.id,
                )
              ) {
                continue;
              }
              if (!turn.tools.has(part.id)) {
                const nativeId = `${turn.scope}${part.id}`;
                // A subagent call keeps no start time here, only its ordinal once it settled.
                if (
                  turn.startedAt.has(part.id) ||
                  (turn.ordinals.has(nativeId) && !state.calls.has(nativeId))
                ) {
                  skipSettled();
                  continue;
                }
                turn.tools.set(part.id, { name: part.name, input: {} });
                turn.startedAt.set(part.id, yield* DateTime.now);
              }
              const tool = turn.tools.get(part.id)!;
              if (typeof part.state.input === "object" && part.state.input !== null) {
                tool.input = part.state.input as Record<string, unknown>;
              }
              tool.canBackground =
                part.state.status === "running" &&
                ((tool.name === "shell" && tool.input["background"] !== true) ||
                  (tool.name === "execute" && part.state.metadata["background"] === true));
              if (part.state.status === "completed") {
                // recoverShells runs first and cannot tell which call launched the shell.
                const shellId = stringField(part.state.metadata, "shellID");
                const moved =
                  tool.movedForSteer === true && shellId !== undefined
                    ? shells.get(shellId)
                    : undefined;
                if (moved !== undefined) {
                  moved.awaited = true;
                  yield* syncRosterAncestors(state);
                }
                // History completes a background launch at once, whatever its command does.
                const launched =
                  tool.name === "shell" ? launchedShellId(part.state.metadata) : undefined;
                if (
                  launched !== undefined &&
                  (yield* recoverLaunch(
                    state,
                    turn,
                    part.id,
                    tool,
                    launched,
                    shellReports.get(launched),
                  ))
                )
                  continue;
                yield* emitTool(state, turn, part.id, "completed", {
                  output: textOf(part.state.content),
                  files: part.state.content.flatMap((content) =>
                    content.type === "file" ? [content] : [],
                  ),
                  metadata: part.state.metadata,
                });
                if (
                  ![...state.imageJobs.values()].some(
                    (job) => job.turn === turn && job.toolId === part.id,
                  )
                )
                  turn.tools.delete(part.id);
              } else if (part.state.status === "error") {
                const aborted = part.state.error.type === "aborted";
                yield* emitTool(state, turn, part.id, aborted ? "interrupted" : "failed", {
                  output: part.state.error.message,
                  metadata: part.state.metadata,
                });
                turn.tools.delete(part.id);
              } else {
                yield* emitTool(state, turn, part.id, "running");
              }
            }
          }
          // The dropped events may have included the start of a command a steer is waiting on.
          yield* backgroundForSteers(state, turn);
          return idle === undefined
            ? undefined
            : {
                outcome: idle.outcome,
                idleID: idle.id,
                error: idle.error,
                // A message newer than the idle entry belongs to a later run the server's exit cut off.
                cutOff:
                  turn.serverExits !== serverExits &&
                  recent.find(
                    (message) =>
                      message.type === "idle" ||
                      message.type === "user" ||
                      message.type === "assistant",
                  ) !== idle,
              };
        }),
      );
    });

    // Restarts retain the previous session.outcome; without an idle item, the lost execution was interrupted.
    const recoverImages = Effect.fn("OpenCode2Adapter.recoverImages")(function* (
      state: ThreadState,
    ) {
      if (![...state.imageJobs.values()].some((job) => job.status === "running")) return;
      yield* OpenCode2Client.paginate(
        { sessionID: Session.ID.make(state.sessionId), type: "synthetic" as const, limit: 100 },
        client.message.list,
      ).pipe(
        Stream.runForEach((message) =>
          message.type === "synthetic" &&
          stringField(message.metadata, "source") === "experimental_image_generate"
            ? imageReport(state, message)
            : Effect.void,
        ),
      );
      if (
        ![...state.imageJobs.values()].some((job) => job.status === "running") ||
        compareSemverVersions(connection.version, "2.2.6") < 0
      )
        return;
      const jobs = yield* connection.imageJobs(state.sessionId);
      for (const job of jobs) {
        if (job.status === "running") continue;
        yield* imageReport(state, {
          text: `Image generation ${job.status}. Output path: ${job.path} (${job.model}).`,
          metadata: { source: "experimental_image_generate", jobID: job.id, state: job.status },
        });
      }
    });

    type ScriptInventory =
      | {
          readonly _tag: "Found";
          readonly jobs: ReadonlyArray<{ readonly id: string; readonly sessionID: string }>;
        }
      | { readonly _tag: "Permanent" }
      | { readonly _tag: "Transient" };

    const listRunningScripts = (
      sessionId: string,
      warning: string,
    ): Effect.Effect<ScriptInventory> =>
      connection.runningScripts(sessionId).pipe(
        Effect.timeout(INVENTORY_TIMEOUT),
        Effect.retry({ times: 1, while: (error) => !isPermanentRecoveryError(error) }),
        Effect.map((page): ScriptInventory => ({ _tag: "Found", jobs: page.data })),
        Effect.catch((error) =>
          Effect.logWarning(warning, error).pipe(
            Effect.as<ScriptInventory>(
              isPermanentRecoveryError(error) ? { _tag: "Permanent" } : { _tag: "Transient" },
            ),
          ),
        ),
      );

    const recoverScripts = Effect.fn("OpenCode2Adapter.recoverScripts")(function* (
      state: ThreadState,
    ) {
      const discovery = state.pendingScriptDiscovery;
      const known = [...state.scriptJobs].map(
        (id) => [id, state.scriptJobSessions.get(id) ?? state.sessionId] as const,
      );
      const extraSessions = new Set(
        known.flatMap(([, sessionId]) => (sessionId === state.sessionId ? [] : [sessionId])),
      );
      const inventories = new Map<string, ReadonlySet<string>>();
      const ownInventory = yield* listRunningScripts(
        state.sessionId,
        "Could not list OpenCode scripts.",
      );
      if (ownInventory._tag === "Found") {
        inventories.set(
          state.sessionId,
          new Set(
            ownInventory.jobs
              .filter((job) => job.sessionID === state.sessionId)
              .map((job) => job.id),
          ),
        );
      }
      for (const sessionId of extraSessions) {
        const childInventory = yield* listRunningScripts(
          sessionId,
          "Could not list OpenCode scripts.",
        );
        if (childInventory._tag === "Found") {
          inventories.set(
            sessionId,
            new Set(
              childInventory.jobs.filter((job) => job.sessionID === sessionId).map((job) => job.id),
            ),
          );
        }
      }
      yield* lock.withPermit(
        Effect.gen(function* () {
          if (threads.get(state.sessionId) !== state || state.pendingScriptDiscovery !== discovery)
            return;
          const ownRunning = inventories.get(state.sessionId);
          if (ownRunning !== undefined && discovery !== undefined) {
            delete state.pendingScriptDiscovery;
            for (const id of ownRunning) {
              if (!discovery.has(id)) state.scriptJobs.add(id);
            }
          } else if (ownInventory._tag === "Permanent" && discovery !== undefined) {
            delete state.pendingScriptDiscovery;
          }
          for (const [id, sessionId] of known) {
            const running = inventories.get(sessionId);
            if (running !== undefined && !running.has(id)) {
              state.scriptJobs.delete(id);
              state.scriptJobSessions.delete(id);
            }
          }
          yield* syncRosterAncestors(state);
        }),
      );
    });

    const stopRecoveredBackground = Effect.fn("OpenCode2Adapter.stopRecoveredBackground")(
      function* (
        activeSessions: Record<string, unknown>,
        handledStops: Map<ThreadState, number>,
        discovered?: {
          readonly children: ReadonlyMap<string, ThreadState>;
          readonly shells: ReadonlySet<ThreadState>;
        },
      ) {
        const stoppedRoots = [...threads.values()].filter(
          (state) =>
            state.subagent === undefined &&
            state.stopDuringReconnect > (handledStops.get(state) ?? 0),
        );
        if (stoppedRoots.length === 0) return true;
        const stopSeqs = new Map<ThreadState, number>();
        const owners = new Map<ThreadState, OrchestrationV2ProviderThread["appThreadId"]>();
        for (const root of stoppedRoots) {
          stopSeqs.set(root, root.stopDuringReconnect);
          owners.set(
            root,
            root.stopDuringReconnectOwner !== undefined
              ? root.stopDuringReconnectOwner
              : root.providerThread.appThreadId,
          );
        }
        const stillOwned = (root: ThreadState) =>
          owners.has(root) && ownedBy(root.sessionId, owners.get(root)!);
        const stoppedSet = new Set(stoppedRoots);
        if (discovered !== undefined) {
          for (const state of discovered.shells) {
            const root = rootOf(state);
            if (stoppedSet.has(root) && stillOwned(root)) {
              yield* recoverShells(state).pipe(Effect.ignore({ log: true }));
            }
          }
        }
        const incompleteRoots = new Set<ThreadState>();
        const markAllIncomplete = () => {
          for (const root of stoppedRoots) {
            if (stillOwned(root)) incompleteRoots.add(root);
          }
        };
        for (const root of stoppedRoots) {
          if (!stillOwned(root)) continue;
          const callers = sessionsOf(root);
          for (const [id, shell] of shells) {
            if (!stillOwned(root)) break;
            if (!shell.running || !callers.includes(shell.state)) continue;
            yield* lock
              .withPermit(
                Effect.suspend(() =>
                  stillOwned(root) ? stopShell(id, () => stillOwned(root)) : Effect.void,
                ),
              )
              .pipe(Effect.ignore({ log: true }));
          }
          for (const caller of callers) {
            if (!stillOwned(root)) break;
            if (compareSemverVersions(connection.version, "2.3.1") >= 0) {
              caller.pendingScriptDiscovery ??= new Set();
              yield* recoverScripts(caller);
              if (
                stillOwned(root) &&
                threads.get(caller.sessionId) === caller &&
                caller.pendingScriptDiscovery !== undefined
              ) {
                incompleteRoots.add(root);
              }
            }
            for (const id of caller.scriptJobs) {
              if (!stillOwned(root)) break;
              yield* lock
                .withPermit(
                  Effect.suspend(() => (stillOwned(root) ? stopScript(caller, id) : Effect.void)),
                )
                .pipe(Effect.ignore({ log: true }));
            }
          }
        }
        const targets = new Map<
          string,
          { readonly root: ThreadState; readonly caller: ThreadState }
        >();
        if (discovered !== undefined) {
          for (const [childId, caller] of discovered.children) {
            const root = rootOf(caller);
            if (stoppedSet.has(root) && stillOwned(root)) targets.set(childId, { root, caller });
          }
        }
        type ParentLookup =
          | { readonly _tag: "Found"; readonly parentId: string | undefined }
          | { readonly _tag: "Failed" };
        const parentCache = new Map<string, ParentLookup>();
        const parentOf = (sessionId: string): Effect.Effect<ParentLookup> => {
          const cached = parentCache.get(sessionId);
          if (cached !== undefined) return Effect.succeed(cached);
          return client.session.get({ sessionID: Session.ID.make(sessionId) }).pipe(
            Effect.timeout(INVENTORY_TIMEOUT),
            Effect.retry({ times: 1, while: (error) => !isPermanentRecoveryError(error) }),
            Effect.map((info) => ({ _tag: "Found" as const, parentId: info.parentID })),
            Effect.catchTags({
              SessionNotFoundError: () =>
                Effect.succeed({ _tag: "Found" as const, parentId: undefined }),
            }),
            Effect.catch((error) =>
              Effect.logWarning(
                "Could not read OpenCode session ancestry while stopping background work.",
                error,
              ).pipe(
                Effect.as<ParentLookup>(
                  isPermanentRecoveryError(error)
                    ? { _tag: "Found", parentId: undefined }
                    : { _tag: "Failed" },
                ),
              ),
            ),
            Effect.tap((result) =>
              Effect.sync(() => {
                parentCache.set(sessionId, result);
              }),
            ),
          );
        };
        const targetForSession = Effect.fnUntraced(function* (sessionId: string) {
          const directOwner = ownerOf(sessionId);
          if (directOwner !== undefined) {
            const root = rootOf(directOwner);
            return stoppedSet.has(root) && stillOwned(root)
              ? { root, caller: directOwner }
              : undefined;
          }
          const first: ParentLookup = yield* parentOf(sessionId);
          if (first._tag === "Failed") {
            markAllIncomplete();
            return undefined;
          }
          const immediateParentId = first.parentId;
          if (immediateParentId === undefined) return undefined;
          let current: string | undefined = immediateParentId;
          const seen = new Set<string>([sessionId]);
          while (current !== undefined) {
            const known = targets.get(current);
            if (known !== undefined) {
              const caller = threads.get(immediateParentId) ?? known.root;
              return stillOwned(known.root) ? { root: known.root, caller } : undefined;
            }
            const owner = ownerOf(current);
            if (owner !== undefined) {
              const root = rootOf(owner);
              if (!stoppedSet.has(root) || !stillOwned(root)) return undefined;
              return { root, caller: threads.get(immediateParentId) ?? root };
            }
            if (seen.has(current)) return undefined;
            seen.add(current);
            const nextParent: ParentLookup = yield* parentOf(current);
            if (nextParent._tag === "Failed") {
              markAllIncomplete();
              return undefined;
            }
            current = nextParent.parentId;
          }
          return undefined;
        });
        for (const sessionId of Object.keys(activeSessions)) {
          // Root threads are interrupted directly by interruptTurn, not as child subagents.
          const existing = threads.get(sessionId);
          if (existing !== undefined && existing.subagent === undefined) continue;
          if (targets.has(sessionId)) continue;
          const target = yield* targetForSession(sessionId);
          if (target !== undefined) targets.set(sessionId, target);
        }
        for (const root of stoppedRoots) {
          if (!stillOwned(root)) continue;
          for (const call of runningCalls(root)) {
            if (call.stopped || (!call.background && call.child === undefined)) continue;
            for (const childId of childrenOf(call)) {
              if (!targets.has(childId)) targets.set(childId, { root, caller: call.state });
            }
          }
        }
        const reached = new Set<string>();
        for (const [childId, { root, caller }] of targets) {
          if (!stillOwned(root)) continue;
          root.stoppedChildren.add(childId);
          if (yield* stopChild(caller, childId)) {
            delete activeSessions[Session.ID.make(childId)];
            reached.add(childId);
            strays.delete(childId);
            if (!threads.has(childId)) rememberBounded(retiredStrays, childId, caller);
          } else {
            strays.set(childId, caller);
          }
        }
        if (compareSemverVersions(connection.version, "2.3.1") >= 0) {
          const scriptTargets = new Map<
            string,
            { readonly root: ThreadState; readonly caller: ThreadState }
          >();
          for (const [childId, entry] of pendingChildScripts) {
            if (
              threads.get(entry.root.sessionId) !== entry.root ||
              !ownedBy(entry.root.sessionId, entry.owner)
            ) {
              pendingChildScripts.delete(childId);
              continue;
            }
            if (stoppedSet.has(entry.root) && stillOwned(entry.root)) {
              scriptTargets.set(childId, { root: entry.root, caller: entry.caller });
            }
          }
          for (const [childId, entry] of targets) {
            if (!threads.has(childId) && stillOwned(entry.root)) {
              scriptTargets.set(childId, entry);
            }
          }
          for (const [childId, { root, caller }] of scriptTargets) {
            if (threads.has(childId) || !stillOwned(root)) {
              pendingChildScripts.delete(childId);
              continue;
            }
            const inventory = yield* listRunningScripts(
              childId,
              "Could not list OpenCode scripts for a stopped child.",
            );
            if (inventory._tag === "Permanent") {
              pendingChildScripts.delete(childId);
              continue;
            }
            if (inventory._tag === "Transient") {
              if (stillOwned(root)) {
                pendingChildScripts.set(childId, { root, caller, owner: owners.get(root)! });
                incompleteRoots.add(root);
              }
              continue;
            }
            pendingChildScripts.delete(childId);
            for (const job of inventory.jobs) {
              if (job.sessionID !== childId || !stillOwned(root)) continue;
              yield* lock.withPermit(
                Effect.gen(function* () {
                  if (!stillOwned(root)) return;
                  const result = yield* connection
                    .cancelScript(job.id)
                    .pipe(Effect.timeout(INVENTORY_TIMEOUT), Effect.exit);
                  if (Exit.isSuccess(result)) {
                    caller.scriptJobs.delete(job.id);
                    caller.scriptJobSessions.delete(job.id);
                    caller.stoppedChildren.add(job.id);
                    root.stoppedChildren.add(job.id);
                    yield* syncRosterAncestors(caller);
                    return;
                  }
                  yield* Effect.logWarning(
                    "Could not cancel a Code Mode script for a stopped child.",
                    result.cause,
                  );
                  caller.scriptJobs.add(job.id);
                  caller.scriptJobSessions.set(job.id, childId);
                  if (root.active === undefined && root.publishedBackgroundWork === undefined) {
                    root.sessionScopedBackground = true;
                  }
                  yield* syncRosterAncestors(caller);
                }),
              );
            }
          }
        }
        yield* lock.withPermit(
          Effect.gen(function* () {
            for (const root of stoppedRoots) {
              if (!stillOwned(root)) continue;
              for (const call of runningCalls(root)) {
                const kids = childrenOf(call);
                if (kids.length > 0 && kids.every((childId) => reached.has(childId))) {
                  call.stopped = true;
                  yield* settleCall(call, "interrupted");
                }
              }
              const callers = sessionsOf(root);
              for (const caller of callers) {
                for (const report of caller.reports.values()) {
                  caller.stoppedChildren.add(report.childId);
                }
                discardWakes(caller, caller.wakes.splice(0));
              }
              yield* syncRosterAncestors(root);
            }
          }),
        );
        for (const [root, seq] of stopSeqs) {
          if (!incompleteRoots.has(root)) handledStops.set(root, seq);
        }
        return incompleteRoots.size === 0;
      },
    );

    const reconcile = Effect.fn("OpenCode2Adapter.reconcile")(function* (
      serverExited: boolean,
      handledStops: Map<ThreadState, number>,
    ) {
      // Read deepest sessions first; subagent turns end before their waiting parents.
      const running = [...threads]
        .filter(([, state]) => state.active !== undefined)
        .toSorted(([left], [right]) => callsAbove(right).length - callsAbove(left).length);
      const background = [...threads.values()].filter(
        (state) =>
          state.subagent === undefined && (hasBackground(state) || state.lostTasks.length > 0),
      );
      const marked = [...threads.values()].some(
        (state) => state.unsettled || state.stopDuringReconnect > 0,
      );
      if (
        running.length === 0 &&
        background.length === 0 &&
        busy.size === 0 &&
        !marked &&
        strays.size === 0 &&
        pendingChildScripts.size === 0
      ) {
        return;
      }
      // Read before the active sessions: a prompt answered in between starts a run they don't list.
      const submitting = new Set(
        running.flatMap(([, { active }]) => (active?.submitting === true ? [active] : [])),
      );
      const active = { ...(yield* client.session.active()) };
      for (const sessionId of busy) if (!(sessionId in active)) busy.delete(sessionId);
      for (const state of threads.values()) {
        if (state.unsettled && !state.stoppedEndAhead && !(state.sessionId in active)) {
          state.unsettledStarted = true;
        }
      }
      for (const [childId, caller] of strays) {
        if (!(childId in active)) {
          strays.delete(childId);
          if (!threads.has(childId)) rememberBounded(retiredStrays, childId, caller);
        }
      }
      const recovered = new Set<ThreadState>();
      const recoverJobs = Effect.fnUntraced(function* (state: ThreadState) {
        if (recovered.has(state)) return;
        recovered.add(state);
        if (state.pendingScriptDiscovery !== undefined || state.scriptJobs.size > 0) {
          yield* recoverScripts(state);
        }
        yield* lock
          .withPermit(recoverImages(state).pipe(Effect.timeout(INVENTORY_TIMEOUT)))
          .pipe(Effect.ignore({ log: true }));
      });
      const settleLost = Effect.fnUntraced(function* (state: ThreadState, ending?: ActiveTurn) {
        const roster = state.providerThread.pendingBackgroundTasks ?? [];
        const lost = runningCalls(state).filter((call) => {
          // The ending turn settles its own foreground calls.
          if (!call.background && call.turn === ending) return false;
          const child = call.child?.sessionId;
          return child === undefined || !(child in active);
        });
        // A server that only dropped its stream still reports a finished subagent to the agent.
        if (serverExited) {
          state.lostTasks.unshift(
            ...roster.filter((task) => lost.some((call) => call.nativeId === task.taskId)),
          );
        }
        for (const call of lost) yield* settleCall(call, "interrupted", LOST_BACKGROUND);
        const sessions = sessionsOf(state);
        for (const session of sessions) {
          discardWakes(session, session.wakes.splice(0));
          session.reports.clear();
        }
        for (const session of sessions.toReversed()) yield* syncRoster(session);
      });
      const discovered = {
        children: new Map<string, ThreadState>(),
        shells: new Set<ThreadState>(),
      };
      for (const [sessionId, state] of running) {
        const turn = state.active;
        if (turn === undefined) continue;
        turn.missedEvents = true;
        const ended = yield* backfill(sessionId, state, sessionId in active, discovered);
        if (rootOf(state).stopDuringReconnect === 0) yield* placeRemainingShells([state]);
        if (ended?.outcome === "missing") {
          delete active[Session.ID.make(sessionId)];
          busy.delete(sessionId);
        }
        // A run stops reading events at an interrupted terminal, so lost work settles before it.
        const settlesLost = !(sessionId in active) && background.includes(state);
        if (settlesLost) yield* Effect.forEach(sessionsOf(state), recoverJobs, { discard: true });
        yield* lock.withPermit(
          Effect.gen(function* () {
            if (state.active !== turn) return;
            if (sessionId in active) {
              return yield* clearHeldEnd(state, turn);
            }
            // The new stream brings this run's events, or its failed request ends the turn.
            if (
              ended === undefined &&
              (turn.submitting || submitting.has(turn)) &&
              !turn.interrupted
            ) {
              return;
            }
            if (settlesLost) yield* settleLost(state, turn);
            // Still held after the read, so history has no later end.
            const held = turn.heldEnd?.status === "failed" ? turn.heldEnd : undefined;
            if (ended?.outcome === "missing") {
              yield* finishTurn(state, held ?? { status: "interrupted" }, "broken");
              return yield* emitLost(state);
            }
            const terminal: TurnTerminal =
              held ??
              (ended?.outcome === "succeeded" && !ended.cutOff
                ? { status: turn.interrupted ? "interrupted" : "completed" }
                : ended?.outcome === "failed"
                  ? {
                      status: "failed",
                      failure:
                        ended.error === undefined
                          ? makeProviderFailure({
                              message:
                                "OpenCode ended the turn with an error while T3 Code was reconnecting.",
                              class: "provider_error",
                            })
                          : executionFailure(ended.error),
                    }
                  : { status: "interrupted" });
            if (
              ended?.outcome === "succeeded" &&
              ended.cutOff &&
              !turn.interrupted &&
              awaitsNewSteer(state, turn)
            ) {
              turn.heldEnd = { ...terminal, marker: { idleID: ended.idleID } };
              return yield* emitLost(state);
            }
            yield* endExecution(
              state,
              turn,
              terminal,
              ended?.idleID === undefined ? undefined : { idleID: ended.idleID },
            );
            yield* emitLost(state);
          }),
        );
      }
      for (const state of threads.values()) yield* recoverJobs(state);
      yield* stopRecoveredBackground(active, handledStops, discovered);
      yield* lock.withPermit(
        Effect.gen(function* () {
          for (const state of background) {
            yield* settleLost(state);
            yield* emitLost(state);
          }
          // Stopped off the lock this reconcile holds; one still running waits for a Stop.
          for (const thread of new Set([...strays.values()].map(rootOf))) {
            yield* Effect.forkIn(stopStrays(thread), sessionScope);
          }
        }),
      );
      const listed = new Map<string, Set<string>>();
      for (const sessionId of Object.keys(active)) {
        const owner = ownerOf(sessionId);
        if (owner === undefined || strays.has(sessionId)) continue;
        const turn = requestTurn(sessionId)?.turn;
        // Replies may settle during these reads; an older snapshot must not ask again.
        const known = new Set([...pending.values()].map((entry) => entry.native.id));
        const sessionID = Session.ID.make(sessionId);
        const [permissions, forms] = yield* Effect.all([
          client.permission.list({ sessionID }),
          client.session.form.list({ sessionID }),
        ]);
        yield* lock.withPermit(
          Effect.gen(function* () {
            if (ownerOf(sessionId) !== owner || requestTurn(sessionId)?.turn !== turn) return;
            listed.set(sessionId, new Set([...permissions, ...forms].map((request) => request.id)));
            const shown = new Set([...pending.values()].map((entry) => entry.native.id));
            for (const request of permissions) {
              if (!shown.has(request.id) && !known.has(request.id))
                yield* onAsked({ type: "permission", request });
            }
            for (const form of forms) {
              if (!shown.has(form.id) && !known.has(form.id))
                yield* onAsked({ type: "form", form });
            }
          }),
        );
      }
      yield* lock.withPermit(
        Effect.gen(function* () {
          for (const entry of Array.from(pending.values())) {
            if (listed.get(entry.sessionId)?.has(entry.native.id) !== true) {
              yield* settleRequest(entry, "cancelled");
            }
          }
        }),
      );
    });

    const reconnect = Effect.gen(function* () {
      // Release the borrow on every failure, including reconnect interruption, so spawned servers can idle-stop.
      const scope = yield* Scope.make();
      const { next, stream } = yield* Effect.gen(function* () {
        const next = yield* borrow.pipe(Effect.provideService(Scope.Scope, scope));
        const events = next.events.pipe(Effect.provideService(Scope.Scope, scope));
        return { next, stream: yield* whileAlive(next.processExit, events) };
      }).pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
      const previous = currentScope;
      // The owner lends a new process only after the old one's exit resolved, so this never waits.
      const serverExited =
        connection.processExit !== undefined &&
        (yield* connection.processExit.pipe(
          Effect.as(true),
          Effect.raceFirst(Effect.succeed(false)),
        ));
      connection = next;
      client = next.client;
      if (serverExited) {
        // The new process discovers its models again.
        listedDirectories.clear();
        discoveryEnds.clear();
        serverExits += 1;
      }
      nativeGoalSupport = supportsNativeGoals();
      session = {
        ...session,
        capabilities: {
          ...session.capabilities,
          turns: { ...session.capabilities.turns, supportsNativeGoals: supportsNativeGoals() },
        },
      };
      currentScope = scope;
      resubscribed = true;
      // A retry replaces the stream that was to bring a stopped run's end.
      for (const state of threads.values()) {
        state.stoppedEndAhead = false;
        state.stopChildrenAhead = false;
      }
      yield* Scope.close(previous, Exit.void);
      // A restarted server forgot T3's MCP servers; the next turn adds them again.
      // The user's stay tracked for removal: a server that only dropped its stream still holds them.
      // The gap may have started a pending prompt unseen, so none may set a later wake's boundary.
      for (const state of threads.values()) {
        if (state.mcp !== undefined) releaseMcp(state, state.mcp);
        state.mcp = undefined;
        state.directoryInvalidation = Symbol();
        // The gap may have hidden a compaction.
        state.deliveredAppNotes.clear();
        state.goalFresh = false;
        state.goalRefreshing = false;
        state.goalRevision += 1;
        for (const prompt of state.externalPrompts.values()) prompt.leads = false;
      }
      if (supportsNativeGoals()) {
        yield* Effect.forEach(
          [...threads.values()],
          (state) => readGoal(state).pipe(Effect.ignore({ log: true })),
          { concurrency: 4, discard: true },
        ).pipe(Effect.timeout(INVENTORY_TIMEOUT), Effect.ignore({ log: true }));
      }
      if (serverExited) for (const shell of shells.values()) shell.serverExited = true;
      for (const state of threads.values()) {
        yield* recoverShells(state).pipe(Effect.ignore({ log: true }));
      }
      const handledStops = new Map<ThreadState, number>();
      // An owned process's exit, rather than a read deadline, bounds recovery; the bounded retry
      // below then borrows a restarted server. HTTP waits stay outside the event lock so Stop can still settle.
      yield* next.processExit === undefined
        ? reconcile(serverExited, handledStops).pipe(Effect.timeout(RECONCILE_TIMEOUT))
        : whileAlive(next.processExit, reconcile(serverExited, handledStops));
      // A turn stopped during recovery is not read, so its shells keep their own rows.
      yield* placeRemainingShells([...threads.values()]);
      return { stream, handledStops };
    }).pipe(
      // Retry and the session failure in follow only see typed errors.
      Effect.catchDefect((cause) =>
        Effect.fail(
          new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "reconnect",
            detail: "Reconnecting to the OpenCode event stream failed unexpectedly.",
            cause,
          }),
        ),
      ),
      // Borrows and process exits stay bounded; only a live owned process is waited on above.
      Effect.retry({
        times: RECONNECT_ATTEMPTS - 1,
        schedule: Schedule.spaced(RECONNECT_DELAY),
        ...(connection.processExit === undefined
          ? {}
          : { while: (error: unknown) => !isPermanentRecoveryError(error) }),
      }),
    );

    let currentScope = initial.scope;
    yield* Effect.addFinalizer(() => Scope.close(currentScope, Exit.void));
    const follow = (
      stream: Stream.Stream<OpenCode2Client.OpenCode2StreamEvent, unknown>,
      /** Waited before reconnecting if this stream ends within RECONNECT_DELAY of opening. */
      earlyEndDelay: Duration.Duration,
    ): Effect.Effect<void> =>
      stream.pipe(
        Stream.runForEach((event) =>
          lock.withPermit(
            Effect.gen(function* () {
              yield* handleEvent(event);
              if (
                event.type === "session.execution.started" ||
                event.type === "unreadable.execution.started" ||
                executionEnd(event.type) ||
                event.type === "unreadable.execution.ended" ||
                event.type === "session.inbox.enqueued" ||
                event.type === "session.inbox.delivered" ||
                event.type === "session.inbox.cancelled"
              ) {
                const sessionId = sessionOfEvent(event);
                const state = sessionId === undefined ? undefined : threads.get(sessionId);
                if (state !== undefined) yield* syncRosterAncestors(state);
              }
            }),
          ),
        ),
        Effect.exit,
        Effect.timed,
        Effect.flatMap(([lasted]) =>
          Effect.gen(function* () {
            turnWaiting = yield* Deferred.make<void>();
            streamFailure = "The OpenCode event stream was lost. Reconnecting.";
            resubscribed = false;
            yield* lock.withPermit(
              Effect.forEach(
                threads.values(),
                (state) =>
                  state.active === undefined ? Effect.void : stopSteerReconciliation(state.active),
                { discard: true },
              ),
            );
            yield* Effect.logWarning("Lost the OpenCode event stream; reconnecting.");
            yield* setStartupPhase("connecting");
            const delay = Duration.isLessThan(lasted, RECONNECT_DELAY)
              ? earlyEndDelay
              : Duration.zero;
            // Failures may contain URLs or response text; annotate only the tag and keep details in cause.
            const next = yield* (
              Duration.isZero(delay) || startingTurns.size > 0
                ? reconnect
                : Deferred.await(turnWaiting).pipe(
                    Effect.timeoutOption(delay),
                    Effect.andThen(reconnect),
                  )
            ).pipe(
              Effect.tapCause((cause) =>
                Effect.logWarning(
                  "Could not reconnect to the OpenCode event stream; failing the session.",
                  cause,
                ).pipe(Effect.annotateLogs({ errorTag: causeErrorTag(cause) })),
              ),
              Effect.option,
              Effect.ensuring(setStartupPhase(undefined)),
            );
            if (next._tag === "None") {
              yield* placeRemainingShells([...threads.values()]);
              return yield* lock.withPermit(
                failAll("The OpenCode event stream was lost and could not reconnect."),
              );
            }
            const hasPendingReconnectStop = () =>
              [...threads.values()].some(
                (state) =>
                  state.subagent === undefined &&
                  state.stopDuringReconnect > (next.value.handledStops.get(state) ?? 0),
              );
            const nextDelay = Duration.isZero(delay)
              ? RECONNECT_DELAY
              : Duration.min(Duration.times(delay, 2), MAX_REOPEN_DELAY);
            const abandonIncompleteStops = Effect.fnUntraced(function* () {
              yield* lock.withPermit(
                Effect.gen(function* () {
                  streamFailure = undefined;
                  for (const state of threads.values()) {
                    const incomplete =
                      state.subagent === undefined &&
                      state.stopDuringReconnect > (next.value.handledStops.get(state) ?? 0);
                    if (incomplete) {
                      for (const [childId, entry] of pendingChildScripts) {
                        if (entry.root === state) pendingChildScripts.delete(childId);
                      }
                    }
                    state.stopDuringReconnect = 0;
                    delete state.stopDuringReconnectOwner;
                    const turn = state.active;
                    if (turn?.heldEnd?.marker !== undefined) yield* reconcileSteers(state, turn);
                    if (incomplete) yield* syncRosterAncestors(state);
                  }
                }),
              );
            });
            let failedPasses = 0;
            while (true) {
              const finished = yield* lock.withPermit(
                Effect.gen(function* () {
                  if (hasPendingReconnectStop()) return false;
                  streamFailure = undefined;
                  for (const state of threads.values()) {
                    state.stopDuringReconnect = 0;
                    delete state.stopDuringReconnectOwner;
                    const turn = state.active;
                    if (turn?.heldEnd?.marker !== undefined) yield* reconcileSteers(state, turn);
                  }
                  return true;
                }),
              );
              if (finished) break;
              const active = yield* client.session.active().pipe(
                Effect.timeout(ACTIVE_CHECK_TIMEOUT),
                Effect.retry({ times: 1, while: (error) => !isPermanentRecoveryError(error) }),
                Effect.map((sessions): Record<string, unknown> => ({ ...sessions })),
                Effect.tapCause((cause) =>
                  Effect.logWarning(
                    "Could not read active OpenCode sessions for a Stop during reconnect.",
                    cause,
                  ),
                ),
                Effect.option,
              );
              if (active._tag === "None") {
                failedPasses += 1;
                if (failedPasses < RECONNECT_ATTEMPTS) {
                  yield* Effect.sleep(RECONNECT_DELAY);
                  continue;
                }
                yield* Effect.logWarning(
                  "Stopped retrying OpenCode background stop recovery after repeated active-session failures.",
                );
                yield* abandonIncompleteStops();
                break;
              }
              const completed = yield* stopRecoveredBackground(
                active.value,
                next.value.handledStops,
              );
              yield* placeRemainingShells([...threads.values()]);
              if (completed) {
                failedPasses = 0;
                continue;
              }
              failedPasses += 1;
              if (failedPasses < RECONNECT_ATTEMPTS) {
                yield* Effect.sleep(RECONNECT_DELAY);
                continue;
              }
              yield* Effect.logWarning(
                "Stopped retrying OpenCode background stop recovery after repeated inventory failures.",
              );
              yield* abandonIncompleteStops();
              break;
            }
            const done = reconnected;
            reconnected = yield* Deferred.make<void>();
            yield* Deferred.succeed(done, undefined);
            return yield* follow(next.value.stream, nextDelay);
          }),
        ),
      );
    // Subscribed before any session or prompt call, so no event of theirs is missed.
    yield* follow(
      yield* connection.events.pipe(Effect.provideService(Scope.Scope, currentScope)),
      Duration.zero,
    ).pipe(Effect.forkScoped);

    yield* Effect.gen(function* () {
      for (const [id, shell] of shells) {
        if (shell.running && shell.unconfirmed === true)
          yield* confirmShell(id, shell).pipe(Effect.ignoreCause({ log: true }));
      }
      const snapshots = yield* lock.withPermit(
        Effect.sync(() =>
          [...shells]
            .filter(([, shell]) => shell.running && shell.unplaced !== true)
            .map(([id, shell]) => ({
              id,
              shell,
              cursor: shell.cursor,
              output: shell.output,
            })),
        ),
      );
      yield* Effect.forEach(
        snapshots,
        (snapshot) =>
          fetchShellOutput(snapshot.id, snapshot).pipe(
            Effect.flatMap((next) =>
              lock.withPermit(
                Effect.gen(function* () {
                  const shell = shells.get(snapshot.id);
                  // An exit, Stop, or recovery may have consumed this cursor while the request was in flight.
                  if (
                    shell !== snapshot.shell ||
                    !shell.running ||
                    shell.cursor !== snapshot.cursor
                  )
                    return;
                  const delta = commitShellOutput(shell, next);
                  if (needsOutputRow(shell)) yield* emitShell(snapshot.id, "running");
                  yield* emitShellOutputDelta(snapshot.id, delta, snapshot.cursor === 0);
                }),
              ),
            ),
            Effect.ignoreCause({ log: true }),
          ),
        { concurrency: 4, discard: true },
      );
    }).pipe(Effect.repeat(Schedule.spaced("2 seconds")), Effect.forkScoped);

    // External servers outlive T3; stop their turns before losing observation.
    if (connection.external) {
      yield* Effect.addFinalizer(() =>
        Effect.forEach(
          [...threads].filter(([, state]) => state.active !== undefined),
          ([sessionId]) =>
            client.session
              .interrupt({ sessionID: Session.ID.make(sessionId) })
              .pipe(Effect.timeout("1 second"), Effect.ignore({ log: true })),
          { concurrency: 8, discard: true },
        ),
      );
    }

    yield* readModels(session.cwd);

    const agentRules = new Map<string, ReadonlyMap<string, ReadonlyArray<Rule>>>();
    const pathsFor = Effect.fnUntraced(function* (
      directory: string,
      agents: ReadonlyArray<string>,
    ) {
      let known = agentRules.get(directory);
      if (known === undefined) {
        // A fresh server lists no agents for its first moments, like its models.
        const listed = yield* client.agent.list({ location: { directory } }).pipe(
          Effect.repeat({
            until: (list) => list.data.length > 0,
            schedule: Schedule.spaced("250 millis"),
          }),
          Effect.timeout("5 seconds"),
          Effect.tapCause((cause) =>
            Effect.logWarning(
              "Could not list OpenCode agents; their path rules are skipped.",
              cause,
            ).pipe(Effect.annotateLogs({ errorTag: causeErrorTag(cause) })),
          ),
          Effect.option,
        );
        if (listed._tag === "None") return [];
        known = new Map(
          listed.value.data.map((agent) => [agent.id, agentPaths(agent.permissions)]),
        );
        agentRules.set(directory, known);
      }
      const paths = new Map<string, Rule>();
      for (const agent of agents) {
        for (const entry of known.get(agent) ?? []) {
          paths.set(`${entry.action}\u0000${entry.resource}`, entry);
        }
      }
      return [...paths.values()];
    });

    const rulesFor = Effect.fnUntraced(function* (
      thread: Pick<ThreadState, "directory" | "agent" | "grants">,
      policy: RulesPolicy,
      appThreadId: string | null,
      registered: ReadonlyArray<{ readonly name: string }> = [],
    ) {
      const plan = policy.interactionMode === "plan";
      const paths =
        policy.runtimeMode === "full-access" && !plan
          ? []
          : yield* pathsFor(thread.directory, plan ? [thread.agent, "plan"] : [thread.agent]);
      const tools =
        appThreadId === null
          ? undefined
          : (yield* mcpSessions.read(ThreadId.make(appThreadId)))?.tools;
      const servers = tools?.servers ?? [];
      const prefix =
        appThreadId === null || servers.length === 0
          ? undefined
          : yield* userMcpPrefixFor(appThreadId);
      const mcpServers =
        prefix === undefined ? [] : servers.map((server) => `${prefix}-${server.name}`);
      return sessionRules(
        policy,
        paths,
        policy.runtimeMode === "full-access" ? [] : thread.grants,
        appThreadId === null ? null : yield* mcpServerNameFor(appThreadId),
        {
          // An external server may be that desktop app, so its browser stays.
          denyNativeBrowser: !connection.external,
          // External servers never receive T3's scheduler. A temporary MCP failure on a managed
          // server must not silently send a follow-up outside the thread.
          denyNativeScheduler: appThreadId !== null && !connection.external,
          mcpServers,
          staleMcpServers: registered
            .map((mcp) => mcp.name)
            .filter((name) => !mcpServers.includes(name)),
          disabledSkills: tools?.disabledSkills ?? [],
        },
      );
    });

    const writeRules = Effect.fnUntraced(function* (state: ThreadState, policy: RulesPolicy) {
      const root = rootOf(state);
      const rules = yield* rulesFor(state, policy, root.providerThread.appThreadId, root.userMcp);
      if (!sameRules(state.rules, rules)) {
        yield* client.session.update({
          sessionID: Session.ID.make(state.sessionId),
          permissions: rules,
        });
        state.rules = rules;
      }
      state.policy = policy;
    });

    const writeTitle = Effect.fnUntraced(function* (state: ThreadState, title: string) {
      const next = title.trim();
      // An empty title asks OpenCode to generate one.
      if (next === "" || next === state.title) return;
      yield* client.session.update({ sessionID: Session.ID.make(state.sessionId), title: next });
      state.title = next;
    });

    const register = (
      providerThread: OrchestrationV2ProviderThread,
      native: {
        readonly id: string;
        readonly model?: ModelRef | undefined;
        readonly agent?: string | undefined;
        readonly title?: string | undefined;
        readonly permissions?: ReadonlyArray<Rule> | undefined;
      },
      directory: string,
    ) => {
      providerThread = withReportedModel(providerThread, native.model);
      const existing = threads.get(native.id);
      if (existing !== undefined) {
        // The caller's roster can list work whose end is still queued behind the last run's events.
        existing.providerThread = {
          ...providerThread,
          pendingBackgroundTasks: existing.providerThread.pendingBackgroundTasks,
        };
        existing.model = native.model;
        existing.directory = directory;
        existing.directoryInvalidation = undefined;
        existing.agent = native.agent ?? existing.agent;
        existing.title = native.title;
        existing.rules = native.permissions;
        return existing;
      }
      const state = newThreadState(native.id, providerThread, directory, undefined);
      state.model = native.model;
      state.agent = native.agent ?? state.agent;
      state.title = native.title;
      state.rules = native.permissions;
      threads.set(native.id, state);
      return state;
    };

    // For a turn whose end was lost, once OpenCode reports its session idle.
    const finishLostTurn = Effect.fnUntraced(function* (state: ThreadState) {
      // Its end may still arrive late; unsettled swallows it and makes the next turn await its start.
      // OpenCode reported it idle, so any later start is a new run.
      state.unsettled = true;
      state.unsettledStarted = true;
      busy.delete(state.sessionId);
      yield* finishTurn(state, { status: "interrupted" });
    });

    // Background reports can wake sessions into history being cut; rollback must wait for them too.
    const ensureQuiet = Effect.fnUntraced(function* (
      sessionId: string,
      verb: "roll back" | "fork",
      sourceBusy = false,
    ) {
      const state = threads.get(sessionId);
      // A stopped turn whose end was lost with the stream stays active here,
      // so OpenCode's own list decides whether it still runs.
      const stopped = state?.active?.interrupted === true ? state.active : undefined;
      const starts = state?.starts;
      const stillWorking = new ProviderAdapter.ProviderAdapterProtocolError({
        driver: OPENCODE_PROVIDER,
        detail: `Cannot ${verb} OpenCode session ${sessionId} while it is still working`,
      });
      if (sourceBusy && stopped === undefined) return yield* stillWorking;
      const busyHere =
        state !== undefined &&
        ((stopped === undefined &&
          (state.active !== undefined || busy.has(sessionId) || owesReport(state))) ||
          (verb === "roll back" && hasBackground(state)));
      const busyThere =
        !busyHere &&
        (state === undefined || state.unsettled || stopped !== undefined) &&
        sessionId in (yield* client.session.active().pipe(Effect.timeout(ACTIVE_CHECK_TIMEOUT)));
      if (busyHere || busyThere) return yield* stillWorking;
      if (state === undefined || stopped === undefined) return;
      yield* lock.withPermit(
        Effect.gen(function* () {
          // A run that started during the check may postdate OpenCode's answer.
          if (state.starts !== starts) return yield* stillWorking;
          if (state.active !== stopped) return;
          yield* finishLostTurn(state);
        }),
      );
      if (sourceBusy || owesReport(state)) return yield* stillWorking;
    });

    const cancelStrandedSteers = Effect.fnUntraced(function* (state: ThreadState) {
      const sessionID = Session.ID.make(state.sessionId);
      for (const inboxID of Array.from(state.strandedSteers)) {
        const cancelled = yield* client.session.inbox
          .cancel({ sessionID, inboxID: SessionMessage.ID.make(inboxID) })
          .pipe(
            Effect.timeout(REQUEST_REPLY_TIMEOUT),
            Effect.catchTags({ SessionNotFoundError: () => Effect.void }),
            Effect.catchIf(
              (error) => OpenCode2Server.httpFailureOf(error)?.response?.status === 404,
              () => Effect.void,
            ),
            Effect.tapCause((cause) =>
              Effect.logWarning("Could not take back an OpenCode steer.", cause),
            ),
            Effect.exit,
            Effect.map(Exit.isSuccess),
          );
        if (cancelled) state.strandedSteers.delete(inboxID);
      }
    });

    // OpenCode 2.0.18 executes even unstaged revert clears; wait so that end cannot settle a T3 turn.
    const clearRevert = Effect.fnUntraced(function* (sessionId: string) {
      const settled = yield* Deferred.make<void>();
      clearing.set(sessionId, settled);
      yield* client.session.revert
        .clear({ sessionID: Session.ID.make(sessionId) })
        .pipe(
          Effect.andThen(Deferred.await(settled)),
          Effect.timeout(REQUEST_REPLY_TIMEOUT),
          Effect.ensuring(Effect.sync(() => clearing.delete(sessionId))),
        );
      stagedReverts.delete(sessionId);
    });

    // Failed/interrupted rollbacks must clear staged reverts before the next prompt commits them.
    // Leave files to T3 checkpoints; history-only rewinds must preserve them.
    const rollBackTo = Effect.fnUntraced(function* (
      sessionId: string,
      boundary: SessionMessage.ID,
    ) {
      const sessionID = Session.ID.make(sessionId);
      threads.get(sessionId)?.deliveredAppNotes.clear();
      // Bound each step so unresponsive servers cannot hold the gate and block the next turn.
      yield* client.session.revert.stage({ sessionID, messageID: boundary, files: false }).pipe(
        Effect.timeout(REQUEST_REPLY_TIMEOUT),
        Effect.andThen(
          client.session.revert.commit({ sessionID }).pipe(Effect.timeout(REQUEST_REPLY_TIMEOUT)),
        ),
        Effect.onError(() =>
          clearRevert(sessionId).pipe(
            Effect.tapError(() => Effect.sync(() => stagedReverts.add(sessionId))),
            Effect.ignore({ log: true }),
          ),
        ),
      );
    });

    // Looked up by id: listing a long session's history to find one prompt takes seconds.
    const isPrompt = (sessionId: string, messageId: string) =>
      client.session.message
        .get({
          sessionID: Session.ID.make(sessionId),
          messageID: SessionMessage.ID.make(messageId),
        })
        .pipe(
          Effect.map((message) => message.type === "user" || message.type === "synthetic"),
          Effect.catchTags({ MessageNotFoundError: () => Effect.succeed(false) }),
          Effect.timeout(REQUEST_REPLY_TIMEOUT),
        );

    const boundaryAfter = Effect.fnUntraced(function* (
      sessionId: string,
      turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
      providerThreadId: OrchestrationV2ProviderThread["id"],
      kept: OrchestrationV2ProviderTurn | undefined,
      operation: "fork" | "rollback",
    ) {
      const missing = new ProviderAdapter.ProviderAdapterProtocolError({
        driver: OPENCODE_PROVIDER,
        detail: "T3 Code could not locate the exact turn boundary in this OpenCode conversation.",
      });
      // OpenCode puts finished wakes before the foreground prompt. T3 replays them after it.
      // Only the last replay includes the whole group in both histories.
      if (operation === "fork" && kept?.nativeTurnRef?.fingerprint?.startsWith(BUFFERED_WAKE)) {
        return yield* missing;
      }
      const later = turns
        .filter(
          (turn) =>
            turn.providerThreadId === providerThreadId &&
            turn.ordinal > (kept?.ordinal ?? 0) &&
            // A dropped prompt can still mark where buffered wakes begin.
            (!isAbsentFromHistory(turn) ||
              turn.nativeTurnRef?.fingerprint?.startsWith(BUFFERED_WAKE) === true) &&
            !isWakeTurn(turn) &&
            !isGoalShowTurn(turn),
        )
        .toSorted((left, right) => left.ordinal - right.ordinal);
      for (const turn of later) {
        const wake = turn.nativeTurnRef?.fingerprint;
        if (operation === "fork" && wake?.startsWith(BUFFERED_WAKE)) {
          const first = wake.slice(BUFFERED_WAKE.length);
          if (!first || !(yield* isPrompt(sessionId, first))) return yield* missing;
          return first;
        }
        if (isAbsentFromHistory(turn)) continue;
        const id = turn.nativeTurnRef?.nativeId;
        if (id?.startsWith(COMMAND_CURSOR)) {
          const cursor = id.slice(COMMAND_CURSOR.length);
          const page = yield* client.message
            .list({
              sessionID: Session.ID.make(sessionId),
              ...(cursor ? { cursor } : { order: "asc" }),
              limit: 1,
            })
            .pipe(Effect.timeout(REQUEST_REPLY_TIMEOUT));
          return page.data[0]?.id ?? null;
        }
        const prompt = promptOf(turn);
        if (prompt !== undefined && (yield* isPrompt(sessionId, prompt))) return prompt;
        // A dropped turn's messages can also have been cut from history since.
        if (turn.promptDropped) continue;
        if (operation === "fork" || prompt === undefined) {
          return yield* missing;
        }
      }
      return null;
    });

    const snapshotOf = Effect.fnUntraced(function* (
      providerThread: OrchestrationV2ProviderThread,
      sessionId: string,
    ) {
      const history = yield* OpenCode2Client.paginate(
        { sessionID: Session.ID.make(sessionId), order: "asc" as const, limit: 100 },
        client.message.list,
      ).pipe(Stream.runCollect);
      const snapshotAt = yield* DateTime.now;
      const messages = history.flatMap((message): Array<OrchestrationV2ConversationMessage> => {
        const text =
          message.type === "user"
            ? message.text
            : message.type === "assistant"
              ? textOf(message.content)
              : "";
        if (text.length === 0 || (message.type !== "user" && message.type !== "assistant")) {
          return [];
        }
        const createdAt = message.time.created;
        return [
          {
            createdBy: message.type === "user" ? "user" : "agent",
            creationSource: "provider",
            id: idAllocator.derive.messageFromProviderItem({
              driver,
              nativeItemId: message.id,
            }),
            threadId: providerThread.appThreadId ?? input.threadId,
            runId: null,
            nodeId: null,
            role: message.type,
            text,
            attachments: [],
            streaming: false,
            createdAt,
            updatedAt: createdAt,
          },
        ];
      });
      const lastUser = history.findLast((message) => message.type === "user")?.id;
      return {
        providerThread: {
          ...providerThread,
          providerSessionId: input.providerSessionId,
          nativeConversationHeadRef: lastUser === undefined ? null : ref(lastUser, "weak"),
          status: "idle" as const,
          updatedAt: snapshotAt,
        },
        messages,
        runtimeRequests: [],
      };
    });

    const rolledBack = Effect.fnUntraced(function* (
      providerThread: OrchestrationV2ProviderThread,
      sessionId: string,
      cut: boolean,
    ) {
      const read = client.message
        .list({ sessionID: Session.ID.make(sessionId), type: "user", order: "desc", limit: 1 })
        .pipe(
          Effect.map((page) => page.data[0]?.id),
          Effect.timeout(REQUEST_REPLY_TIMEOUT),
        );
      // After a cut, a failed read must not fail the rollback; without one it is the only check.
      const head = cut
        ? yield* read.pipe(
            Effect.catch((cause) =>
              Effect.logWarning("OpenCode rollback could not read the new conversation head", {
                sessionId,
                cause,
              }).pipe(Effect.as(undefined)),
            ),
          )
        : yield* read;
      return {
        providerThread: {
          ...providerThread,
          providerSessionId: input.providerSessionId,
          nativeConversationHeadRef: head === undefined ? null : ref(head, "weak"),
          status: "idle" as const,
          updatedAt: yield* DateTime.now,
        },
        messages: [],
        runtimeRequests: [],
      };
    });

    const withAppNotes = (notes: AppNotes, text: string) =>
      [appNotesText(notes), text].filter((part) => part.length > 0).join("\n\n");

    /** What the session's history holds, plus what its unread steers will add to it. */
    const seenAppNotes = (state: ThreadState, turn: ActiveTurn) => {
      const seen: DeliveredAppNotes = new Map(state.deliveredAppNotes);
      for (const [inboxID, steer] of turn.steers) {
        if (!state.strandedSteers.has(inboxID)) recordAppNotes(seen, steer.appNotes ?? []);
      }
      return seen;
    };

    const promptText = Effect.fnUntraced(function* (
      turnInput: ProviderAdapter.ProviderAdapterTurnInput,
    ) {
      return trimMessageText(
        yield* providerMessageTextWithAttachmentPaths({
          text: turnInput.message.text,
          attachments: turnInput.message.attachments,
          resolveAttachmentPath: host.resolveAttachmentPath,
          resolveExtractedTextPath: host.resolveExtractedTextPath,
        }),
      );
    });

    const promptImages = Effect.fnUntraced(function* (attachments: ReadonlyArray<ChatAttachment>) {
      const images: Array<PromptImages.PromptImage> = [];
      // An external server may not share T3's attachment directory.
      if (connection.external) return images;
      for (const attachment of attachments) {
        if (!isProviderNativeImageAttachment(attachment)) continue;
        const path = host.resolveAttachmentPath(attachment);
        if (path === null) continue;
        // OpenCode rejects the whole prompt if an attached file is missing.
        const exists = yield* fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false));
        if (exists) images.push({ path, name: attachment.name });
      }
      return images;
    });

    // Gone counts as removed: OpenCode forgets runtime servers when it restarts or evicts a Location.
    const deleteMcp = (mcp: McpTarget, limit: Duration.Input) =>
      client.mcp.remove({ server: mcp.name, location: { directory: mcp.directory } }).pipe(
        Effect.catchTags({ McpServerNotFoundError: () => Effect.void }),
        Effect.timeout(limit),
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not remove an MCP server from OpenCode.", {
            server: mcp.name,
            errorTag: causeErrorTag(cause),
            reasonCount: cause.reasons.length,
          }).pipe(Effect.as(false)),
        ),
      );

    /**
     * The add or removal on its way to OpenCode for each server. OpenCode changes a directory's
     * servers one at a time and still runs an add whose request was cut, but answers 404 at once to
     * a removal sent meanwhile and registers the server afterwards. So a change is never cut, and
     * the next one for that server is sent once it is answered.
     */
    const mcpWrites = new Map<
      string,
      { readonly fiber: Fiber.Fiber<unknown, unknown>; removal?: Fiber.Fiber<boolean> }
    >();
    // Longer than OpenCode holds a change back, so one it never answers does not block the next.
    const MCP_WRITE_TIMEOUT = "1 minute";

    const writeMcp = Effect.fnUntraced(function* <A, E>(
      mcp: McpTarget,
      request: Effect.Effect<A, E>,
    ) {
      const key = mcpKey(mcp);
      const previous = mcpWrites.get(key);
      const fiber = yield* Effect.suspend(() =>
        previous === undefined ? Effect.void : Fiber.await(previous.fiber),
      ).pipe(Effect.andThen(request), Effect.forkIn(sessionScope, { startImmediately: true }));
      const write = { fiber };
      mcpWrites.set(key, write);
      fiber.addObserver(() => {
        if (mcpWrites.get(key) === write) mcpWrites.delete(key);
      });
      return fiber;
    });

    /** `wanted` is asked once earlier changes to the server are done; false interrupts the caller. */
    const addMcp = (
      mcp: McpTarget,
      config: Mcp.LocalConfig | Mcp.RemoteConfig,
      wanted = () => true,
    ) =>
      writeMcp(
        mcp,
        Effect.suspend(() =>
          wanted()
            ? client.mcp.add({ server: mcp.name, location: { directory: mcp.directory }, config })
            : Effect.interrupt,
        ).pipe(Effect.timeout(MCP_WRITE_TIMEOUT)),
      ).pipe(Effect.flatMap(Fiber.join));

    /** False when OpenCode refused or has not answered in time; the removal then goes on by itself. */
    const removeMcp = Effect.fn("OpenCode2Adapter.removeMcp")(function* (
      mcp: McpTarget & { readonly start?: { readonly fiber: Fiber.Fiber<unknown> } },
    ) {
      if (mcp.start) yield* Fiber.interrupt(mcp.start.fiber);
      let removal = mcpWrites.get(mcpKey(mcp))?.removal;
      if (removal === undefined) {
        removal = yield* writeMcp(mcp, deleteMcp(mcp, MCP_WRITE_TIMEOUT));
        const write = mcpWrites.get(mcpKey(mcp));
        if (write?.fiber === removal) write.removal = removal;
      }
      return yield* Fiber.join(removal).pipe(
        Effect.timeoutOrElse({
          duration: "5 seconds",
          orElse: () =>
            Effect.logWarning("OpenCode is still removing an MCP server.", {
              server: mcp.name,
            }).pipe(Effect.as(false)),
        }),
      );
    });

    // User servers an unloaded thread failed to remove, retried at shutdown.
    const strandedUserMcp: Array<McpTarget> = [];

    // The session's fibers have ended by now, so these removals are sent directly.
    yield* Effect.addFinalizer(() =>
      Effect.forEach(
        [
          ...[...threads.values()].flatMap((state) => [
            ...(state.mcp === undefined ? [] : [state.mcp]),
            ...state.userMcp,
          ]),
          ...strandedUserMcp,
        ],
        (mcp) => deleteMcp(mcp, "5 seconds"),
        { concurrency: 8, discard: true },
      ),
    );

    /**
     * Registers the thread's MCP servers every turn, since idle Location
     * eviction drops them, and removes the ones settings no longer give it.
     * Each server is optional: one OpenCode rejects is logged and the turn still runs.
     */
    const prepareUserMcp = Effect.fnUntraced(function* (
      state: ThreadState,
      threadId: ThreadId,
      directory: string,
      mcpSession: McpProviderSession.McpProviderSessionConfig | undefined,
    ) {
      // Unlike T3's own endpoint, the user's servers do not depend on reaching
      // T3, so an external OpenCode server gets them too.
      const servers = mcpSession?.tools?.servers ?? [];
      if (servers.length === 0 && state.userMcp.length === 0) return;
      const prefix = yield* userMcpPrefixFor(threadId);
      const wanted = new Set(servers.map((server) => `${prefix}-${server.name}`));
      // One whose removal fails stays tracked, so the next turn or Stop retries it.
      state.userMcp = yield* Effect.filter(
        state.userMcp,
        (mcp) => {
          if (mcp.directory === directory && wanted.has(mcp.name)) return Effect.succeed(true);
          releaseMcp(state, mcp);
          return removeMcp(mcp).pipe(Effect.map((removed) => !removed));
        },
        { concurrency: 8 },
      );
      let fresh = false;
      const toAdd = servers.map((server) => {
        const name = `${prefix}-${server.name}`;
        let mcp = state.userMcp.find(
          (entry) => entry.name === name && entry.directory === directory,
        );
        if (mcp === undefined) {
          mcp = { name, directory };
          // Tracked before the add, so Stop also removes one an interruption cut short.
          state.userMcp.push(mcp);
          fresh = true;
        }
        claimMcp(state, mcp);
        return { server, mcp };
      });
      yield* Effect.forEach(
        toAdd,
        Effect.fnUntraced(function* ({ server, mcp }) {
          // One start at a time: a second one beside it could connect the server twice.
          // Its settings stay the same meanwhile: T3 reads them only when it attaches the thread.
          if (mcp.start === undefined || mcp.start.fiber.pollUnsafe() !== undefined) {
            // OpenCode adds one server of a directory at a time and connects it before the next, so
            // one that hangs would hold up all others. Added disabled, each connects on its own.
            const config =
              server.transport.type === "stdio"
                ? new Mcp.LocalConfig({
                    type: "local",
                    command: [server.transport.command, ...server.transport.args],
                    environment: mcpServerVariableRecord(server.transport.env),
                    disabled: true,
                  })
                : new Mcp.RemoteConfig({
                    type: "remote",
                    url: server.transport.url,
                    headers: mcpServerVariableRecord(server.transport.headers),
                    disabled: true,
                  });
            const target = { server: mcp.name, location: { directory } };
            const reconnecting = yield* Deferred.make<void>();
            // With a shared server a start can outlive its session. It must not add the server back
            // after the last user removed it, or touch the one a newer session added since.
            const stillUsed = () => mcpUsers.get(mcpKey(mcp))?.has(state) === true;
            const fiber = yield* addMcp(mcp, config, stillUsed).pipe(
              Effect.andThen(client.mcp.list({ location: { directory } })),
              // The answer can get lost, and asking again changes nothing.
              Effect.retry({ times: 2 }),
              Effect.flatMap(({ data }) => {
                if (!stillUsed()) return Effect.void;
                // Re-adding an unchanged config keeps its connection, or its failure.
                const status = data.find(({ name }) => name === mcp.name)?.status.status;
                if (status === "disabled") return client.mcp.connect(target);
                // Turns do not wait for this one: a broken server would slow each of them.
                if (status === "failed")
                  return Deferred.succeed(reconnecting, undefined).pipe(
                    Effect.andThen(client.mcp.connect(target)),
                  );
                return Effect.void;
              }),
              // Longer than OpenCode tries: a connect cut short can leave the server pending.
              Effect.timeout("1 minute"),
              Effect.catchCause((cause) =>
                Effect.logWarning("Could not start an MCP server in OpenCode.", {
                  server: server.name,
                  errorTag: causeErrorTag(cause),
                  reasonCount: cause.reasons.length,
                }),
              ),
              Effect.forkIn(sessionScope, { startImmediately: true }),
            );
            const wait = yield* Effect.raceFirst(
              Fiber.await(fiber),
              Deferred.await(reconnecting),
            ).pipe(
              Effect.timeoutOrElse({
                duration: INVENTORY_TIMEOUT,
                orElse: () =>
                  Effect.logWarning("An MCP server in OpenCode is still starting.", {
                    server: server.name,
                  }),
              }),
              Effect.forkIn(sessionScope, { startImmediately: true }),
            );
            mcp.start = { fiber, wait };
          }
          yield* Fiber.await(mcp.start.wait);
        }),
        { concurrency: "unbounded", discard: true },
      );
      // As for T3's server: before 2.2.6 a new server's tools load 100 ms after it connects.
      if (fresh && compareSemverVersions(connection.version, "2.2.6") < 0) {
        yield* Effect.sleep(MCP_TOOL_RELOAD_SETTLE);
      }
    });

    /** Adds T3's own server and reconnects it if OpenCode left it failed. True once connected. */
    const startT3Mcp = Effect.fnUntraced(function* (
      mcp: NonNullable<ThreadState["mcp"]>,
      endpoint: string,
    ) {
      const location = { directory: mcp.directory };
      const target = { server: mcp.name, location };
      const readStatus = Effect.gen(function* () {
        while (true) {
          const changed = yield* Deferred.make<void>();
          mcp.statusChanged = changed;
          const { data } = yield* client.mcp.list({ location });
          const status = data.find(({ name }) => name === mcp.name)?.status.status;
          if (status === "connected") mcp.connected = !(yield* Deferred.isDone(changed));
          if (status !== "pending") return status;
          yield* Deferred.await(changed);
        }
      });
      let settle = mcp.connected === undefined;
      // Idle Location eviction drops runtime MCP servers without clearing T3's cache.
      // Re-adding an unchanged config keeps its existing connection, or its failure.
      yield* addMcp(
        mcp,
        new Mcp.RemoteConfig({
          type: "remote",
          url: endpoint,
          headers: { Authorization: mcp.credential },
          oauth: false,
        }),
      );
      if (mcp.connected) return true;
      // An add or connect cut short leaves the server pending for good on OpenCode 2.4.0.
      let status = yield* readStatus.pipe(
        Effect.timeoutOrElse({
          duration: "2 seconds",
          orElse: () => Effect.succeed("pending" as const),
        }),
      );
      if (status !== "connected") {
        settle = true;
        // Succeeds even when the server fails again.
        yield* client.mcp.connect(target);
        status = yield* readStatus;
      }
      // Before 2.2.6, OpenCode loads a new server's tools 100 ms after it connects, and a prompt sent sooner lacks them.
      if (settle && compareSemverVersions(connection.version, "2.2.6") < 0) {
        yield* Effect.sleep(MCP_TOOL_RELOAD_SETTLE);
      }
      return status === "connected";
    });

    const prepareTurn = Effect.fnUntraced(function* (
      sessionId: string,
      state: ThreadState,
      turnInput: ProviderAdapter.ProviderAdapterTurnInput,
      variant: string | undefined,
    ) {
      const mcpSession = yield* mcpSessions.read(turnInput.threadId);
      // OpenCode offers a session only the MCP servers of the directory it is in.
      const directory = state.directory;
      const name = yield* mcpServerNameFor(turnInput.threadId);
      // An external server may not reach T3's MCP endpoint, as with 1.x.
      const wanted =
        mcpSession === undefined || connection.external
          ? undefined
          : { name, directory, credential: mcpSession.authorizationHeader };
      if (
        state.mcp !== undefined &&
        (wanted === undefined ||
          state.mcp.directory !== wanted.directory ||
          state.mcp.credential !== wanted.credential)
      ) {
        releaseMcp(state, state.mcp);
        yield* removeMcp(state.mcp);
        state.mcp = undefined;
      }
      let mcpAvailable = false;
      if (wanted !== undefined) {
        const mcp: NonNullable<ThreadState["mcp"]> = (state.mcp ??= wanted);
        claimMcp(state, mcp);
        if (mcp.start === undefined || mcp.start.fiber.pollUnsafe() !== undefined) {
          mcp.start = {
            fiber: yield* startT3Mcp(mcp, mcpSession!.endpoint).pipe(
              // Longer than OpenCode tries, so that it is not cut short.
              Effect.timeout("1 minute"),
              Effect.catchCause((cause) =>
                Effect.logWarning("Could not add T3 Code's MCP server to OpenCode.", cause).pipe(
                  Effect.as(false),
                ),
              ),
              Effect.forkIn(sessionScope, { startImmediately: true }),
            ),
          };
        }
        mcpAvailable = yield* Fiber.await(mcp.start.fiber).pipe(
          Effect.map((exit) => Exit.isSuccess(exit) && exit.value),
          Effect.timeoutOrElse({
            duration: INVENTORY_TIMEOUT,
            orElse: () =>
              Effect.logWarning("T3 Code's MCP server in OpenCode is still starting.").pipe(
                Effect.as(false),
              ),
          }),
        );
      }
      yield* prepareUserMcp(
        state,
        turnInput.threadId,
        directory,
        connection.external
          ? mcpSession
          : yield* McpProviderSession.withCommandsOnFirstUse(mcpSession, {
              agent: "opencode",
              cwd: directory,
              environment: connection.environment,
            }),
      );
      const captain = McpProviderSession.isCaptainSession(mcpSession);
      const runtime = {
        agentFeedback: mcpAvailable ? (turnInput.agentFeedback ?? "off") : "off",
        harness: "OpenCode",
        runtimePolicy: turnInput.runtimePolicy,
        pullRequestLinking: !captain,
      };
      const guidance = [
        t3OrchestrationSystemPrompt(
          mcpAvailable && !captain,
          mcpSession?.capabilities?.has("device") === true,
          mcpSession?.capabilities?.has("preview") === true,
        ),
        mcpAvailable && !captain
          ? 'To wait for a background shell you started (tests, a build), call `t3_background_wait` with `taskIds: ["<shellId>"]` before you end your turn. If it ends only after the user acts, such as approving a sign-in link you sent, also pass `needsUserAction: true`. Do not mark work you leave running, or PRs.'
          : undefined,
      ];
      const withGuidance = (runtimeInstructions: string) =>
        [runtimeInstructions, ...guidance]
          .filter((part) => part !== undefined && part.length > 0)
          .join("\n\n");
      // A subagent can run another model or variant than its thread, so its copy names neither.
      const forSubagents = withGuidance(buildRuntimeInstructions(runtime));
      if (forSubagents !== state.subagentInstructions?.value) {
        state.subagentInstructions = { value: forSubagents, sessions: new Set() };
      }
      const instructions = withGuidance(
        buildRuntimeInstructions({
          ...runtime,
          model: turnInput.modelSelection.model,
          reasoningEffort: variant,
        }),
      );
      if (instructions !== state.instructions) {
        yield* client.session.instructions.entry.put({
          sessionID: Session.ID.make(sessionId),
          key: INSTRUCTIONS_KEY,
          value: instructions,
        });
        state.instructions = instructions;
      }
    });

    const publishTurnStart = Effect.fnUntraced(function* (state: ThreadState, turn: ActiveTurn) {
      yield* emitProviderTurn(turn, turn.providerTurn);
      state.providerThread = {
        ...state.providerThread,
        status: "active",
        firstRunOrdinal: state.providerThread.firstRunOrdinal ?? turn.input.runOrdinal,
        lastRunOrdinal: turn.input.runOrdinal,
        updatedAt: turn.providerTurn.startedAt ?? (yield* DateTime.now),
      };
      yield* emitProviderThread(state);
      yield* setSessionStatus("running", null);
    });

    const beginTurn = Effect.fn("OpenCode2Adapter.beginTurn")(function* (
      state: ThreadState,
      turnInput: ProviderAdapter.ProviderAdapterTurnInput,
      nativeId: string,
      awaitingStart: boolean,
      emitStart = true,
    ) {
      const startedAt = yield* DateTime.now;
      const nativeTurnId = `${state.sessionId}:attempt:${turnInput.attemptId}`;
      const providerTurn: OrchestrationV2ProviderTurn = {
        id: idAllocator.derive.providerTurn({ driver, nativeTurnId }),
        providerThreadId: turnInput.providerThread.id,
        nodeId: turnInput.rootNodeId,
        runAttemptId: turnInput.attemptId,
        nativeTurnRef: ref(nativeId, "weak"),
        ordinal: turnInput.providerTurnOrdinal,
        status: "running",
        startedAt,
        completedAt: null,
      };
      const turn = makeTurn(turnInput, providerTurn, {
        scope: `${turnInput.attemptId}:`,
        awaitingStart,
      });
      if (!isContinuation(turnInput)) {
        turn.promptId = nativeId;
        turn.awaitingFirstMessage = true;
      }
      if (streamFailure !== undefined) {
        return yield* new ProviderAdapter.ProviderAdapterEventStreamError({
          driver,
          providerSessionId: input.providerSessionId,
          cause: streamFailure,
        });
      }
      state.active = turn;
      state.sessionScopedBackground = false;
      if (emitStart) yield* publishTurnStart(state, turn);
      return turn;
    });

    const applyWakeRef = (turn: ActiveTurn, wake: Wake) => {
      const current = turn.providerTurn.nativeTurnRef;
      if (current === null || (wake.first === undefined && !wake.hasLaterBufferedWake)) return;
      turn.providerTurn = {
        ...turn.providerTurn,
        nativeTurnRef: {
          ...current,
          ...(wake.first === undefined ? {} : ref(wake.first, "weak")),
          ...(wake.hasLaterBufferedWake ? { fingerprint: BUFFERED_WAKE + (wake.first ?? "") } : {}),
        },
      };
    };

    const replay = Effect.fnUntraced(function* (wake: Wake) {
      wake.dropped = true;
      replaying = wake;
      yield* Effect.forEach(wake.events, (event) => route(event, sessionOfEvent(event), true), {
        discard: true,
      }).pipe(Effect.ensuring(Effect.sync(() => (replaying = undefined))));
    });

    const discardWakes = (caller: ThreadState, wakes: ReadonlyArray<Wake>) => {
      const retired = new Set<string>();
      const retire = (childId: string) => {
        const info = announced.get(childId);
        if (info === undefined) return;
        announced.delete(childId);
        childOwners.delete(childId);
        strays.set(childId, caller);
        retired.add(childId);
        threads.get(info.parentID ?? "")?.stoppedChildren.add(childId);
      };
      for (const wake of wakes) {
        wake.dropped = true;
        for (const childId of wake.children) retire(childId);
      }
      for (let grew = retired.size > 0; grew;) {
        grew = false;
        for (const [childId, info] of announced) {
          if (info.parentID === undefined || !retired.has(info.parentID)) continue;
          retire(childId);
          grew = true;
        }
      }
    };

    // Stop strays serially outside lock; an unresponsive child must not block all events.
    const stopStrays = (thread: ThreadState) =>
      Effect.forEach(
        [...strays].flatMap(([childId, caller]) => (rootOf(caller) === thread ? [childId] : [])),
        (childId) =>
          client.session.interrupt({ sessionID: Session.ID.make(childId) }).pipe(
            Effect.asVoid,
            Effect.catchTags({ SessionNotFoundError: () => Effect.void }),
            Effect.timeout(INTERRUPT_TIMEOUT),
            Effect.tap(() =>
              Effect.sync(() => {
                const caller = strays.get(childId);
                strays.delete(childId);
                if (caller !== undefined && !threads.has(childId)) {
                  rememberBounded(retiredStrays, childId, caller);
                }
              }),
            ),
            Effect.ignore({ log: true }),
          ),
        { discard: true },
      );

    // User prompts join running autonomous executions, taking ownership and replacing their continuation.
    const takeRunningWake = Effect.fnUntraced(function* (state: ThreadState, turn: ActiveTurn) {
      const buffered = state.wakes[0];
      if (buffered?.running === false && turn.providerTurn.nativeTurnRef != null) {
        for (const [index, wake] of state.wakes.entries()) {
          wake.hasLaterBufferedWake = state.wakes[index + 1]?.running === false;
        }
        // A queued wake owns its own reply. Keep the foreground ID for rollback and reconnect.
        turn.providerTurn = {
          ...turn.providerTurn,
          nativeTurnRef: {
            ...turn.providerTurn.nativeTurnRef,
            fingerprint: BUFFERED_WAKE + (buffered.first ?? ""),
          },
        };
      }
      const wake = state.wakes.at(-1);
      if (wake?.running !== true) {
        yield* publishTurnStart(state, turn);
        return;
      }
      state.wakes.pop();
      // The joined run's start already passed. A stopped run's late start keeps the wait, so that
      // run's end cannot settle this turn; an idle answer clears unsettled before either is read.
      if (!state.unsettled && !state.lateStart) turn.awaitingStart = false;
      if (wake.first !== undefined) startHistoryAt(turn, wake.first);
      yield* publishTurnStart(state, turn);
      yield* replay(wake);
      for (const session of sessionsOf(state).toReversed()) yield* syncRoster(session);
      yield* syncRosterAncestors(state);
    });

    const runWake = Effect.fnUntraced(function* (
      state: ThreadState,
      turnInput: ProviderAdapter.ProviderAdapterTurnInput,
    ) {
      yield* lock.withPermit(
        Effect.gen(function* () {
          const turn = yield* beginTurn(
            state,
            turnInput,
            wakeTurnId(state.sessionId, turnInput.attemptId),
            false,
            false,
          );
          const index = state.wakes.findIndex(
            (held) => held.messageId === turnInput.message.messageId,
          );
          if (index < 0) {
            yield* publishTurnStart(state, turn);
            return yield* finishTurn(state, { status: "completed" });
          }
          // Continuations cannot reorder; earlier wakes stranded by cancel or failed dispatch would pin the session.
          discardWakes(state, state.wakes.splice(0, index));
          yield* Effect.forkIn(stopStrays(state), sessionScope);
          const wake = state.wakes.shift()!;
          if (wake.after !== undefined) turn.before = wake.after;
          if (wake.running) clearUnsettled(state);
          applyWakeRef(turn, wake);
          yield* publishTurnStart(state, turn);
          yield* replay(wake);
          for (const session of sessionsOf(state).toReversed()) yield* syncRoster(session);
          yield* syncRosterAncestors(state);
        }),
      );
    });

    const stopBackground = Effect.fnUntraced(function* (
      state: ThreadState,
      owner: OrchestrationV2ProviderThread["appThreadId"],
      stoppedJobs: Set<string> | undefined,
    ) {
      const owned = () => ownedBy(state.sessionId, owner);
      const stopJob = (stop: ReturnType<typeof stopShell | typeof stopScript>) =>
        lock
          .withPermit(Effect.suspend(() => (owned() ? stop : Effect.void)))
          .pipe(Effect.ignore({ log: true }));
      for (const [id, shell] of shells) {
        if (!shell.running || !sessionsOf(state).includes(shell.state)) continue;
        stoppedJobs?.add(id);
        yield* stopJob(stopShell(id, owned));
      }
      if (!owned()) return;
      // OpenCode can still be creating an unnamed call's child, so the marked turn's end stops it.
      const calls = runningCalls(state).filter(
        (call) => call.background && (call.child !== undefined || stoppedJobs === undefined),
      );
      for (const call of calls) call.stopped = true;
      const callers = sessionsOf(state);
      for (const caller of callers) {
        if (caller.pendingScriptDiscovery !== undefined) yield* recoverScripts(caller);
        for (const id of caller.scriptJobs) {
          stoppedJobs?.add(id);
          yield* stopJob(stopScript(caller, id));
        }
      }
      // Ended subagent calls can run again to answer their own background reports.
      const followUps = callers.filter(
        (caller) =>
          caller.subagent !== undefined &&
          busy.has(caller.sessionId) &&
          !isOrchestrationV2WorkActive(caller.subagent.call.status),
      );
      const children = new Map(
        calls.flatMap((call) => childrenOf(call).map((childId) => [childId, call.state] as const)),
      );
      const unreached = new Set<string>();
      for (const [childId, caller] of children) {
        if (!owned() || !(yield* stopChild(caller, childId))) unreached.add(childId);
      }
      for (const followUp of followUps) {
        if (!owned()) break;
        yield* client.session
          .interrupt({ sessionID: Session.ID.make(followUp.sessionId) })
          .pipe(
            Effect.catchTags({ SessionNotFoundError: () => Effect.void }),
            Effect.timeout(INTERRUPT_TIMEOUT),
            Effect.ignore({ log: true }),
          );
      }
      yield* lock.withPermit(
        Effect.gen(function* () {
          for (const call of calls) {
            if (childrenOf(call).some((childId) => unreached.has(childId))) continue;
            yield* settleCall(call, "interrupted");
          }
          if (!owned()) return;
          for (const caller of callers) {
            for (const report of caller.reports.values()) {
              caller.stoppedChildren.add(report.childId);
            }
          }
          const running = state.wakes.some((wake) => wake.running);
          discardWakes(state, state.wakes.splice(0));
          yield* syncRosterAncestors(state);
          if (running && owned()) {
            markUnsettled(state);
            yield* client.session
              .interrupt({ sessionID: Session.ID.make(state.sessionId) })
              .pipe(Effect.timeout(INTERRUPT_TIMEOUT), Effect.ignore({ log: true }));
          }
        }),
      );
      if (owned()) yield* stopStrays(state);
    });

    const listSkills = (location: { readonly directory: string }) =>
      client.skill.list({ location }).pipe(
        Effect.timeout(INVENTORY_TIMEOUT),
        Effect.map((list) => new Set<string>(list.data.map((skill) => skill.id))),
        Effect.orElseSucceed(() => new Set<string>()),
      );

    // A directory OpenCode is still scanning lists none or some of its skills.
    // OpenCode 2.2.5 answers its model list only once the scan has ended (observed, not documented).
    const skillsMentioned = Effect.fnUntraced(function* (
      location: { readonly directory: string },
      text: string,
    ) {
      const mentions = skillMentions(userTextOfExpandedCitations(text));
      if (mentions.length === 0) return [];
      const known = yield* listSkills(location);
      if (mentions.some((name) => !known.has(name))) {
        yield* readModels(location.directory);
        for (const name of yield* listSkills(location)) known.add(name);
      }
      return mentions.filter((name) => known.has(name));
    });

    const submit = Effect.fnUntraced(function* (
      sessionId: string,
      turnInput: ProviderAdapter.ProviderAdapterTurnInput,
      state: ThreadState,
      turn: ActiveTurn,
      id: SessionMessage.ID,
    ) {
      const sessionID = Session.ID.make(sessionId);
      const sending = () => {
        if (state.active !== turn || turn.interrupted) return false;
        turn.unsent = false;
        return true;
      };
      const finishControl = lock.withPermit(
        Effect.suspend(() =>
          state.active === turn ? finishTurn(state, { status: "completed" }) : Effect.void,
        ),
      );
      // A cancelled start aborts the request, which usually never arrives and so starts nothing Stop could end.
      const cutOff = Effect.onInterrupt(() =>
        Effect.sync(() => {
          if (state.active !== turn || turn.unsent || turn.promptQueued) return;
          turn.unsent = true;
          state.abortedSends.set(id, false);
        }),
      );
      const text = (turnInput.bareCommand?.text ?? turnInput.message.text).trim();
      const bare =
        turnInput.bareCommand !== undefined || turnInput.message.attachments.length === 0;
      const goalCommand = supportsNativeGoals() ? parseGoalCommand(turnInput.message) : null;
      if (goalCommand?.type === "show") {
        if (!sending()) return;
        if (!busy.has(sessionId)) turn.goalShowStarts = state.starts;
        yield* readGoal(state).pipe(cutOff);
        return yield* finishControl;
      }
      if (bare && text === "/compact") {
        if (!sending()) return;
        return yield* client.session.compact({ sessionID, id }).pipe(Effect.asVoid, cutOff);
      }
      const location = { directory: turnInput.runtimePolicy.cwd ?? host.paths.cwd };
      const command = bare ? commandOf(text) : undefined;
      if (command !== undefined) {
        const commands = yield* client.command.list({ location }).pipe(
          Effect.timeout(INVENTORY_TIMEOUT),
          Effect.map((list) => list.data),
          Effect.orElseSucceed(() => []),
        );
        if (commands.some((entry) => entry.name === command.name)) {
          // session.command neither accepts nor returns our ID; record the preceding history boundary.
          const newest = yield* client.message.list({ sessionID, order: "desc", limit: 1 });
          const before = newest.data[0]?.id ?? null;
          if (!sending()) return;
          turn.before = before;
          turn.awaitingFirstMessage = false;
          if (turnInput.bareCommand !== undefined) {
            turn.providerTurn = { ...turn.providerTurn, contextDeferred: true };
            yield* emitProviderTurn(turn, turn.providerTurn);
            yield* turnInput.bareCommand.onSend;
          }
          if (
            promptOf(turn.providerTurn) === id &&
            (newest.cursor.previous !== undefined || before === null)
          ) {
            turn.providerTurn = {
              ...turn.providerTurn,
              nativeTurnRef: {
                ...turn.providerTurn.nativeTurnRef,
                ...ref(COMMAND_CURSOR + (newest.cursor.previous ?? ""), "weak"),
              },
            };
            yield* emitProviderTurn(turn, turn.providerTurn);
          }
          if (goalCommand?.type === "pause" || goalCommand?.type === "clear") {
            // OpenCode rejects pausing or clearing a missing goal; Codex treats that as a no-op.
            yield* client.session.command({ sessionID, ...command }).pipe(
              Effect.catchIf(
                (error) =>
                  error._tag === "CommandExecutionError" && error.message === "No goal is set.",
                () => Effect.void,
              ),
              cutOff,
            );
            return yield* finishControl;
          }
          // The reply waits for the whole execution, which may wait on a question this turn must answer.
          const commandStart = yield* Deferred.make<void>();
          commandStarts.set(sessionId, commandStart);
          const reply = yield* client.session.command({ sessionID, ...command }).pipe(
            Effect.tapCause((cause) =>
              Deferred.isDoneUnsafe(commandStart)
                ? Effect.logWarning("OpenCode command failed after it started.", cause)
                : Effect.void,
            ),
            Effect.exit,
            Effect.ensuring(
              Effect.sync(() => {
                if (commandStarts.get(sessionId) === commandStart) commandStarts.delete(sessionId);
              }),
            ),
            Effect.forkIn(sessionScope),
          );
          const replied = yield* Effect.raceFirst(
            Fiber.join(reply).pipe(Effect.asSome),
            Deferred.await(commandStart).pipe(Effect.as(Option.none())),
          );
          // Once started, the execution's events own the turn.
          if (Option.isNone(replied)) return;
          yield* replied.value;
          // A command that never prompts the model starts no execution, so no event ends its turn.
          const idle = () => state.active === turn && !busy.has(sessionId);
          if (!idle()) return;
          const active = yield* client.session
            .active()
            .pipe(Effect.timeout(ACTIVE_CHECK_TIMEOUT), Effect.option);
          // Its outcome is unknown, so fail it visibly; a trailing execution end is swallowed and the next turn rechecks.
          const settleUnchecked = (message: string) =>
            Effect.logWarning(message).pipe(
              Effect.andThen(
                lock.withPermit(
                  Effect.suspend(() => {
                    // A held end means an execution ran during the check and owns the turn.
                    if (!idle() || turn.heldEnd !== undefined) return Effect.void;
                    markUnsettled(state);
                    return finishTurn(
                      state,
                      turn.interrupted
                        ? { status: "interrupted" }
                        : {
                            status: "failed",
                            failure: makeProviderFailure({
                              message: "T3 Code couldn't confirm how the OpenCode command ended.",
                              class: "provider_error",
                            }),
                          },
                    );
                  }),
                ),
              ),
            );
          if (active._tag === "None") {
            return yield* settleUnchecked("Could not check whether an OpenCode command started.");
          }
          if (sessionId in active.value) return;
          // An execution that already ended left history behind; its events may still trail this reply.
          const ran = yield* OpenCode2Client.paginate(
            { sessionID, order: "desc" as const, limit: 1 },
            client.message.list,
          ).pipe(
            Stream.takeWhile((message) => message.id !== before),
            Stream.filter(
              (message) =>
                message.type === "user" || message.type === "assistant" || message.type === "idle",
            ),
            Stream.runHead,
            Effect.timeout(ACTIVE_CHECK_TIMEOUT),
            Effect.option,
          );
          if (ran._tag === "None") {
            return yield* settleUnchecked("Could not check whether an OpenCode command ran.");
          }
          if (ran.value._tag === "Some") return;
          return yield* lock.withPermit(
            Effect.suspend(() =>
              idle()
                ? endExecution(state, turn, {
                    status: turn.interrupted ? "interrupted" : "completed",
                  })
                : Effect.void,
            ),
          );
        }
      }
      // Mentions in inline handoff history are history, not this turn's skill.
      const skills = yield* skillsMentioned(
        location,
        turnInput.message.text.slice(turnInput.inlineContextLength),
      );
      const images = yield* promptImages(turnInput.message.attachments);
      const messageText = turnInput.resume ? "" : yield* promptText(turnInput);
      yield* turnInput.onPromptOffer ?? Effect.void;
      const { stopRequests } = turn;
      yield* PromptImages.promptWithoutDamagedImages(
        images,
        Effect.fnUntraced(function* ({ images, leftOut, refusal }) {
          if ((refusal !== undefined && turn.stopRequests !== stopRequests) || !sending()) {
            if (refusal === undefined) return;
            // Stop found the refused prompt in flight, so it may not settle the turn itself.
            turn.unsent = true;
            return yield* lock.withPermit(
              Effect.suspend(() =>
                state.active === turn ? finishTurn(state, { status: "interrupted" }) : Effect.void,
              ),
            );
          }
          const appNotes = turnInput.resume
            ? []
            : unseenAppNotes(turnInput.appContext, state.deliveredAppNotes);
          yield* client.session.prompt({
            sessionID,
            id,
            text: PromptImages.withLeftOutImages(withAppNotes(appNotes, messageText), leftOut),
            ...PromptImages.promptImageFiles(images),
            ...(skills.length === 0
              ? {}
              : { skills: skills.map((id) => ({ id: Skill.ID.make(id) })) }),
          });
          recordAppNotes(state.deliveredAppNotes, appNotes);
        }),
      ).pipe(cutOff);
    });

    const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
      retireProcess: Effect.suspend(() => connection.retire ?? Effect.void),
      // A reconnect can move the session to a new owned process; an external server outlives T3.
      ...(connection.processExit === undefined
        ? {}
        : { processExit: Effect.suspend(() => connection.processExit ?? Effect.never) }),
      instanceId,
      driver,
      providerSessionId: input.providerSessionId,
      get providerSession() {
        return session;
      },
      events: Stream.fromQueue(events),
      // Idle release must wait for background children and held wakes after parent settlement.
      hasPendingBackgroundWork: Effect.sync(() =>
        [...threads.values()].some(
          (state) => owesWork(state) || state.leftovers.size > 0 || state.lostTasks.length > 0,
        ),
      ),
      hasPendingBackgroundWorkForThread: (providerThread) =>
        Effect.sync(() => {
          const nativeId = providerThread.nativeThreadRef?.nativeId;
          const state = nativeId == null ? undefined : threads.get(nativeId);
          return (
            state !== undefined &&
            (hasBackground(state) || state.leftovers.size > 0 || state.lostTasks.length > 0)
          );
        }),
      backgroundTaskProbeAfterStop: (providerThread) =>
        Effect.sync(() => {
          const nativeId = providerThread.nativeThreadRef?.nativeId;
          const state = nativeId == null ? undefined : threads.get(nativeId);
          if (state === undefined) return () => false;
          // A stopped child can still be busy delivering its cancellation report.
          const ids = new Set(backgroundTasks(state).map((task) => task.taskId));
          if (sessionsOf(state).some((session) => session.pendingScriptDiscovery !== undefined)) {
            // A failed script inventory leaves only the stored task IDs to go on.
            for (const task of providerThread.pendingBackgroundTasks ?? []) {
              if (task.kind === "background_task") ids.add(task.taskId);
            }
          }
          // A reloaded child is tracked by its node until OpenCode reports its outcome.
          const leftovers = new Set(state.leftovers);
          return (nativeItemId: string) =>
            ids.has(nativeItemId) ||
            (leftovers.size > 0 &&
              leftovers.has(idAllocator.derive.nodeFromProviderItem({ driver, nativeItemId })));
        }),
      getModelContextWindow: (selection, cwd) =>
        selection.instanceId === instanceId
          ? windowOf(cwd === undefined ? session.cwd : cwd, selection.model)
          : undefined,
      ensureThread: Effect.fn("OpenCode2Adapter.ensureThread")(
        function* (threadInput) {
          if (threadInput.existingProviderThread?.nativeThreadRef != null) {
            return yield* runtime.resumeThread({
              providerThread: threadInput.existingProviderThread,
              threadId: threadInput.threadId,
              modelSelection: threadInput.modelSelection,
              runtimePolicy: threadInput.runtimePolicy,
            });
          }
          yield* readModelsOnce(threadInput.runtimePolicy.cwd);
          const model = listedModelRef(threadInput.modelSelection, threadInput.runtimePolicy.cwd);
          if (model === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: OPENCODE_PROVIDER,
              detail: malformedModel(threadInput.modelSelection.model),
            });
          }
          const directory = threadInput.runtimePolicy.cwd ?? host.paths.cwd;
          const policy = threadInput.runtimePolicy;
          const permissions = yield* rulesFor(
            { directory, agent: "build", grants: [] },
            policy,
            threadInput.threadId,
          );
          // A session created with a title is never titled by OpenCode's own model, so leave it unset.
          const created = yield* client.session.create({
            location: Location.PublicRef.make({ directory: AbsolutePath.make(directory) }),
            model,
            permissions,
          });
          const createdAt = yield* DateTime.now;
          const providerThread: OrchestrationV2ProviderThread = {
            ...(threadInput.existingProviderThread ?? {
              id: idAllocator.derive.providerThread({ driver, nativeThreadId: created.id }),
              driver,
              providerInstanceId: instanceId,
              appThreadId: threadInput.threadId,
              ownerNodeId: null,
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt,
            }),
            providerSessionId: input.providerSessionId,
            nativeThreadRef: ref(created.id),
            nativeConversationHeadRef: null,
            status: "idle",
            updatedAt: createdAt,
          };
          const state = register(
            providerThread,
            {
              id: created.id,
              model: created.model,
              agent: created.agent,
              title: created.title,
              permissions,
            },
            directory,
          );
          state.policy = policy;
          return state.providerThread;
        },
        (effect, threadInput) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderAdapterError(cause)
                ? cause
                : new ProviderAdapter.ProviderAdapterEnsureThreadError({
                    driver,
                    threadId: threadInput.threadId,
                    cause,
                  }),
            ),
          ),
      ),
      resumeThread: Effect.fn("OpenCode2Adapter.resumeThread")(
        function* (threadInput) {
          const sessionId = yield* sessionIdOf(threadInput.providerThread);
          if (threadInput.runtimePolicy !== undefined) {
            yield* readModelsOnce(threadInput.runtimePolicy.cwd);
          }
          const native = yield* client.session.get({ sessionID: Session.ID.make(sessionId) });
          const providerThread: OrchestrationV2ProviderThread = {
            ...threadInput.providerThread,
            providerSessionId: input.providerSessionId,
            status: "idle",
            updatedAt: yield* DateTime.now,
          };
          const cwd = threadInput.runtimePolicy?.cwd;
          const loaded = threads.has(sessionId);
          const state = register(providerThread, native, cwd ?? native.location.directory);
          if (!loaded) {
            state.loadedAt = providerThread.updatedAt;
            latestLoads.set(sessionId, state.loadedAt);
            yield* stopLeftoverRequests(state);
            yield* releaseLeftoverChildren(state);
          }
          if (!loaded && supportsNativeGoals()) {
            yield* readGoal(state).pipe(
              Effect.timeout(INVENTORY_TIMEOUT),
              Effect.ignore({ log: true }),
            );
          }
          if (!loaded) yield* recoverShells(state).pipe(Effect.ignore({ log: true }));
          if (!loaded && compareSemverVersions(connection.version, "2.3.1") >= 0) {
            if (!hasBackground(state)) state.sessionScopedBackground = true;
            state.pendingScriptDiscovery = new Set();
          }
          if (state.pendingScriptDiscovery !== undefined) yield* recoverScripts(state);
          yield* writeRules(state, threadInput.runtimePolicy ?? state.policy);
          if (cwd != null && native.location.directory !== cwd) {
            yield* client.session.move({
              sessionID: Session.ID.make(sessionId),
              directory: AbsolutePath.make(cwd),
            });
          }
          return state.providerThread;
        },
        (effect, threadInput) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderAdapterError(cause)
                ? cause
                : new ProviderAdapter.ProviderAdapterResumeThreadError({
                    driver,
                    providerSessionId: input.providerSessionId,
                    providerThreadId: threadInput.providerThread.id,
                    cause,
                  }),
            ),
          ),
      ),
      compactThread: (turnInput) =>
        runtime.startTurn({ ...turnInput, message: { ...turnInput.message, text: "/compact" } }),
      resumeTurn: (input) => runtime.startTurn(ProviderAdapter.resumeTurnInput(input)),
      startTurn: Effect.fn("OpenCode2Adapter.startTurn")(
        function* (turnInput) {
          startingTurns.add(turnInput);
          // Waited out before the session's gate, so a rollback or fork is not
          // held behind a reconnect.
          if (streamFailure !== undefined) {
            yield* Deferred.succeed(turnWaiting, undefined);
            yield* Deferred.await(reconnected).pipe(Effect.timeout(RECONNECT_WAIT), Effect.ignore);
          }
          // Before the turn is announced: Stop can cancel a start only until then.
          if (
            streamFailure === undefined &&
            !isContinuation(turnInput) &&
            !(supportsNativeGoals() && parseGoalCommand(turnInput.message)?.type === "show")
          ) {
            yield* awaitListedModel(
              directoryOf(turnInput.runtimePolicy.cwd),
              turnInput.modelSelection.model,
            );
          }
          if (streamFailure !== undefined) {
            return yield* new ProviderAdapter.ProviderAdapterEventStreamError({
              driver,
              providerSessionId: input.providerSessionId,
              cause: streamFailure,
            });
          }
          // Gate checks/setup so rollback/fork sees either no turn or the installed turn; prompt outside it.
          const started = yield* exclusive(turnInput.providerThread)(
            Effect.gen(function* () {
              const sessionId = yield* sessionIdOf(turnInput.providerThread);
              const state = threads.get(sessionId);
              if (state === undefined) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: OPENCODE_PROVIDER,
                  detail: `OpenCode session ${sessionId} is not registered`,
                });
              }
              const stopped = state.active;
              // OpenCode confirmed this Stop, but the event that ends the run can be late or never sent,
              // such as when its disk is full.
              if (stopped?.interruptConfirmed === true && busy.has(sessionId)) {
                const starts = new Map(
                  sessionsOf(state).map((session) => [session, session.starts]),
                );
                const active = yield* client.session
                  .active()
                  .pipe(Effect.timeout(ACTIVE_CHECK_TIMEOUT), Effect.option);
                yield* lock.withPermit(
                  Effect.suspend(() => {
                    if (
                      active._tag === "None" ||
                      sessionId in active.value ||
                      state.active !== stopped ||
                      state.starts !== starts.get(state) ||
                      // A reconnect reads what the turn missed before it settles the turn.
                      streamFailure !== undefined
                    ) {
                      return Effect.void;
                    }
                    // Its subagents' ends can be lost with it, which would keep the thread loaded.
                    for (const [session, seen] of starts) {
                      if (!(session.sessionId in active.value) && session.starts === seen) {
                        busy.delete(session.sessionId);
                      }
                    }
                    return finishLostTurn(state);
                  }),
                );
              }
              if (state.active !== undefined) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: OPENCODE_PROVIDER,
                  detail: `OpenCode session ${sessionId} already has an active turn`,
                  reason: "previous_turn_active",
                });
              }
              if (isContinuation(turnInput)) return yield* runWake(state, turnInput);
              const afterUnsettled = state.unsettled;
              let stillStopping = false;
              if (state.unsettled) {
                const running = client.session.active().pipe(
                  Effect.timeout(ACTIVE_CHECK_TIMEOUT),
                  Effect.map((active) => sessionId in active),
                );
                stillStopping = yield* running;
                if (stillStopping) {
                  const interrupted = yield* client.session
                    .interrupt({ sessionID: Session.ID.make(sessionId) })
                    .pipe(
                      Effect.timeout(INTERRUPT_TIMEOUT),
                      Effect.tapError((cause) =>
                        Effect.logWarning("Could not stop the previous OpenCode run.", cause),
                      ),
                      Effect.option,
                    );
                  // Stopped background work reports back in a run of its own, which ends moments
                  // later. An unanswered interrupt could still hit this prompt, so that one fails.
                  if (Option.isSome(interrupted)) {
                    yield* Effect.sync(() => !state.unsettled).pipe(
                      Effect.repeat({
                        until: (ended) => ended,
                        schedule: Schedule.spaced("50 millis"),
                      }),
                      Effect.timeoutOption(STOPPING_RUN_TIMEOUT),
                    );
                    // Without an answer the run may still be going, so this prompt fails as unsent.
                    stillStopping =
                      state.unsettled &&
                      (yield* running.pipe(
                        Effect.timeout(STOPPED_RUN_CHECK_TIMEOUT),
                        Effect.orElseSucceed(() => true),
                      ));
                  }
                }
                if (!stillStopping) clearUnsettled(state);
              }
              const promptId = turnPromptId(sessionId, turnInput.attemptId, yield* DateTime.now);
              const begin = beginTurn(state, turnInput, promptId, afterUnsettled).pipe(
                Effect.tap((turn) =>
                  Effect.sync(() => {
                    turn.unsent = true;
                  }),
                ),
              );
              if (stillStopping) {
                yield* begin;
                return yield* finishTurn(state, {
                  status: "failed",
                  failure: makeProviderFailure({
                    message: OPENCODE_2_STILL_STOPPING,
                    class: "provider_error",
                  }),
                });
              }
              const model = listedModelRef(turnInput.modelSelection, turnInput.runtimePolicy.cwd);
              if (model === undefined) {
                yield* begin;
                return yield* finishTurn(state, {
                  status: "failed",
                  failure: makeProviderFailure({
                    message: malformedModel(turnInput.modelSelection.model),
                    class: "validation_error",
                  }),
                });
              }
              yield* refreshDirectory(state).pipe(
                Effect.timeout(REQUEST_REPLY_TIMEOUT),
                Effect.ignore({ log: true }),
              );
              // Switch to the plan agent before writing rules to retain its own path allows.
              const agent = agentFor(turnInput);
              if (agent !== state.agent) {
                yield* client.session.switchAgent({
                  sessionID: Session.ID.make(sessionId),
                  agent: Agent.ID.make(agent),
                });
                state.agent = agent;
              }
              // Refresh stale mode rules; running subagent updates are best effort because they outlive this turn.
              yield* writeRules(state, turnInput.runtimePolicy);
              // A root thread's seed or generated title is left to OpenCode, which titles the session itself.
              if (
                turnInput.appThread.titleRenamed === true ||
                turnInput.appThread.lineage.parentThreadId !== null
              ) {
                yield* writeTitle(state, turnInput.appThread.title).pipe(
                  Effect.timeout(REQUEST_REPLY_TIMEOUT),
                  Effect.ignore({ log: true }),
                );
              }
              for (const call of runningCalls(state)) {
                if (call.child === undefined) continue;
                yield* writeRules(call.child, turnInput.runtimePolicy).pipe(
                  Effect.timeout(REQUEST_REPLY_TIMEOUT),
                  Effect.ignore({ log: true }),
                );
              }
              if (!sameModel(model, state.model)) {
                yield* client.session.switchModel({ sessionID: Session.ID.make(sessionId), model });
                state.model = model;
              }
              // Old undelivered steers would run first; failed rollback stages would commit on this prompt.
              yield* cancelStrandedSteers(state);
              if (stagedReverts.has(sessionId)) yield* clearRevert(sessionId);
              yield* prepareTurn(sessionId, state, turnInput, model.variant);
              const turn = yield* lock.withPermit(
                Effect.gen(function* () {
                  const turn = yield* beginTurn(state, turnInput, promptId, afterUnsettled, false);
                  turn.unsent = true;
                  yield* takeRunningWake(state, turn);
                  return turn;
                }),
              );
              return { state, sessionId, turn, promptId };
            }),
          );
          startingTurns.delete(turnInput);
          if (started === undefined) return;
          const { state, sessionId, turn, promptId } = started;
          turn.submitting = true;
          yield* submit(sessionId, turnInput, state, turn, promptId).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                turn.submitting = false;
              }),
            ),
            // Forget externally deleted sessions so the next turn recreates them with handoff.
            Effect.catchTags({
              SessionNotFoundError: () =>
                finishTurn(
                  state,
                  {
                    status: "failed",
                    failure: makeProviderFailure({
                      message:
                        "The OpenCode session no longer exists. Send the message again to continue in a new session.",
                      class: "provider_error",
                    }),
                  },
                  "broken",
                ).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      threads.delete(sessionId);
                      if (state.mcp !== undefined) releaseMcp(state, state.mcp);
                      for (const mcp of state.userMcp) releaseMcp(state, mcp);
                    }),
                  ),
                ),
            }),
            Effect.tapError((cause) =>
              state.active === turn
                ? Effect.gen(function* () {
                    if (!CLEAR_PROMPT_REJECTIONS.has(cause._tag)) markUnsettled(state);
                    yield* finishTurn(state, {
                      status: "failed",
                      failure: makeProviderFailure({ cause, class: "provider_error" }),
                    });
                  })
                : Effect.void,
            ),
          );
        },
        (effect, turnInput) =>
          effect.pipe(
            Effect.ensuring(Effect.sync(() => startingTurns.delete(turnInput))),
            Effect.mapError((cause) =>
              isProviderAdapterError(cause)
                ? cause
                : new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    cause,
                  }),
            ),
          ),
      ),
      steerTurn: Effect.fn("OpenCode2Adapter.steerTurn")(
        function* (steerInput) {
          const sessionId = yield* sessionIdOf(steerInput.providerThread);
          const state = threads.get(sessionId);
          const turn = state?.active;
          if (
            state === undefined ||
            turn === undefined ||
            turn.providerTurn.id !== steerInput.providerTurnId ||
            turn.interrupted
          ) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: OPENCODE_PROVIDER,
              detail: `OpenCode turn ${steerInput.providerTurnId} is not active`,
            });
          }
          const inboxID = steerPromptId(sessionId, steerInput.message.messageId);
          if (turn.settledInbox.has(inboxID)) return;
          const steer = {
            type: "steer.updated",
            driver,
            threadId: steerInput.threadId,
            runId: steerInput.runId,
            messageId: steerInput.message.messageId,
            status: "pending",
          } as const;
          const admitted = yield* Deferred.make<
            void,
            ProviderAdapter.ProviderAdapterProtocolError
          >();
          const admission: SteerAdmission = {
            admitted,
            event: steer,
            status: "preparing",
            serverExits,
            appNotes: turn.steers.get(inboxID)?.appNotes,
          };
          turn.steers.set(inboxID, admission);
          const previouslyUnconfirmed = state.strandedSteers.delete(inboxID);
          const releaseSubmission = (uncertain: boolean) => {
            if (!turn.steers.has(inboxID)) return;
            if (previouslyUnconfirmed || uncertain) state.strandedSteers.add(inboxID);
            else {
              turn.steers.delete(inboxID);
              state.strandedSteers.delete(inboxID);
            }
          };
          const { images, messageText, skills } = yield* Effect.gen(function* () {
            const images = yield* promptImages(steerInput.message.attachments);
            const messageText = trimMessageText(
              yield* providerMessageTextWithAttachmentPaths({
                text: steerInput.message.text,
                attachments: steerInput.message.attachments,
                resolveAttachmentPath: host.resolveAttachmentPath,
                resolveExtractedTextPath: host.resolveExtractedTextPath,
              }),
            );
            const skills = yield* skillsMentioned(
              { directory: directoryOf(turn.input.runtimePolicy.cwd) },
              steerInput.message.text,
            );
            return { images, messageText, skills };
          }).pipe(
            Effect.onInterrupt(() =>
              lock.withPermit(
                Effect.gen(function* () {
                  releaseSubmission(false);
                  if (state.active === turn) yield* endIfSettled(state, turn);
                }),
              ),
            ),
          );
          // An earlier attempt may have arrived while this retry prepared its files.
          const settled = yield* lock.withPermit(
            Effect.gen(function* () {
              if (turn.settledInbox.has(inboxID)) return true;
              if (state.active !== turn || turn.interrupted) {
                releaseSubmission(false);
                if (state.active === turn) {
                  if (turn.interrupted && turn.heldEnd !== undefined) {
                    turn.heldEnd = { status: "interrupted" };
                  }
                  yield* endIfSettled(state, turn);
                }
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: OPENCODE_PROVIDER,
                  detail: `OpenCode turn ${steerInput.providerTurnId} is not active`,
                });
              }
              // OpenCode can deliver before session.prompt returns.
              if (!previouslyUnconfirmed) yield* emit(steer);
              admission.appNotes ??= unseenAppNotes(
                steerInput.appContext,
                seenAppNotes(state, turn),
              );
              admission.status = "sent";
              admission.serverExits = serverExits;
              if (turn.heldEnd?.marker !== undefined && streamFailure === undefined) {
                yield* reconcileSteers(state, turn, RECONNECT_DELAY);
              }
              return false;
            }),
          );
          if (settled) return;
          const { stopRequests } = turn;
          yield* PromptImages.promptWithoutDamagedImages(
            images,
            Effect.fnUntraced(function* ({ images, leftOut, refusal }) {
              if (
                refusal !== undefined &&
                (state.active !== turn || turn.stopRequests !== stopRequests)
              ) {
                return yield* refusal;
              }
              yield* client.session.prompt({
                sessionID: Session.ID.make(sessionId),
                id: inboxID,
                text: PromptImages.withLeftOutImages(
                  withAppNotes(admission.appNotes ?? [], messageText),
                  leftOut,
                ),
                ...PromptImages.promptImageFiles(images),
                ...(skills.length === 0
                  ? {}
                  : { skills: skills.map((id) => ({ id: Skill.ID.make(id) })) }),
                delivery: "steer",
              });
            }),
          ).pipe(
            Effect.raceFirst(Deferred.await(admitted)),
            Effect.catch((cause) =>
              lock.withPermit(
                Effect.gen(function* () {
                  if (
                    turn.steers.get(inboxID)?.status === "accepted" ||
                    turn.settledInbox.has(inboxID)
                  ) {
                    return;
                  }
                  // Leave delivery pending for the worker's retry or Stop's unread-steer sweep.
                  releaseSubmission(!CLEAR_PROMPT_REJECTIONS.has(cause._tag));
                  if (state.active === turn) yield* endIfSettled(state, turn);
                  return yield* cause;
                }),
              ),
            ),
          );
          yield* lock.withPermit(acceptSteer(state, turn, inboxID));
        },
        (effect, steerInput) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderAdapterError(cause)
                ? cause
                : new ProviderAdapter.ProviderAdapterSteerRunError({
                    driver,
                    providerThreadId: steerInput.providerThread.id,
                    providerTurnId: steerInput.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
      interruptTurn: Effect.fn("OpenCode2Adapter.interruptTurn")(
        function* (interruptInput) {
          const sessionId = yield* sessionIdOf(interruptInput.providerThread);
          const state = threads.get(sessionId);
          if (state === undefined) return;
          const turn = state.active;
          // User Stop must end background children and their report execution; steering leaves them running.
          if (interruptInput.requestRuntimeRestart === true) {
            if (
              streamFailure !== undefined &&
              ownedBy(sessionId, interruptInput.providerThread.appThreadId)
            ) {
              const root = rootOf(state);
              root.stopDuringReconnect += 1;
              root.stopDuringReconnectOwner = root.providerThread.appThreadId;
            }
            if (turn?.providerTurn.id === interruptInput.providerTurnId) {
              turn.stoppedJobs ??= new Set();
            }
            yield* stopBackground(
              state,
              interruptInput.providerThread.appThreadId,
              turn?.stoppedJobs,
            );
          }
          if (
            turn === undefined ||
            turn.providerTurn.id !== interruptInput.providerTurnId ||
            // The wait above can outlast this turn, and the session can already run another thread's.
            (state.active !== turn &&
              !ownedBy(sessionId, interruptInput.providerThread.appThreadId))
          ) {
            return;
          }
          turn.interruptAttempts += 1;
          turn.stopRequests += 1;
          turn.interrupted = true;
          for (const { native, turn: shownIn } of pending.values()) {
            if (native.type !== "permission" || native.tool === undefined) continue;
            if (shownIn !== turn && native.tool.turn !== turn) continue;
            (native.tool.turn.stoppedAwaitingApproval ??= new Set()).add(native.tool.id);
          }
          const releaseInterruptAttempt = () => {
            turn.interruptAttempts -= 1;
            if (!turn.interruptConfirmed && turn.interruptAttempts === 0) {
              turn.interrupted = false;
              turn.stoppedJobs = undefined;
              turn.stoppedAwaitingApproval = undefined;
            }
          };
          const sentOn = currentScope;
          const reply = yield* client.session
            .interrupt({ sessionID: Session.ID.make(sessionId) })
            .pipe(
              Effect.timeoutOption(INTERRUPT_TIMEOUT),
              Effect.tapError(() => Effect.sync(releaseInterruptAttempt)),
            );
          if (reply._tag === "None") {
            if (state.active !== turn) return;
            // The turn stays open: its tools may still run, and the user decides whether to Force stop.
            return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
              driver: OPENCODE_PROVIDER,
              providerThreadId: interruptInput.providerThread.id,
              providerTurnId: interruptInput.providerTurnId,
              timeoutMs: INTERRUPT_TIMEOUT,
            });
          }
          if (reply.value.interrupted) {
            turn.interruptConfirmed = true;
          }
          // Recovery may hold the terminal event behind a blocked history read.
          if (reply.value.interrupted && streamFailure !== undefined) {
            return yield* lock.withPermit(
              Effect.gen(function* () {
                if (state.active !== turn) return;
                // Only a stream already open when Stop was sent is sure to bring the run's end.
                markUnsettled(
                  state,
                  resubscribed && currentScope === sentOn,
                  interruptInput.requestRuntimeRestart === true,
                );
                yield* finishTurn(state, { status: "interrupted" });
              }),
            );
          }
          // Stop between steer executions retracts pending steers and skips any run they already started.
          if (!reply.value.interrupted && state.active === turn && turn.heldEnd !== undefined) {
            const settledHeldEnd = yield* lock.withPermit(
              Effect.gen(function* () {
                if (state.active !== turn || turn.heldEnd === undefined) return false;
                markUnsettled(state);
                yield* finishTurn(state, { status: "interrupted" });
                return true;
              }),
            );
            if (settledHeldEnd) return yield* cancelStrandedSteers(state);
          }
          if (!reply.value.interrupted && state.active === turn && turn.unsent) {
            return yield* lock.withPermit(finishTurn(state, { status: "interrupted" }));
          }
          // OpenCode can drop a run without an end event, such as when its disk is full.
          // Before the run's start is seen, an idle session may still be about to run the prompt.
          if (!reply.value.interrupted && state.active === turn && busy.has(sessionId)) {
            const starts = state.starts;
            const active = yield* client.session.active().pipe(
              Effect.timeout(ACTIVE_CHECK_TIMEOUT),
              Effect.tapError(() => Effect.sync(releaseInterruptAttempt)),
            );
            const settledLostTurn = yield* lock.withPermit(
              Effect.gen(function* () {
                if (
                  state.active !== turn ||
                  sessionId in active ||
                  state.starts !== starts ||
                  // A reconnect reads what the turn missed before it settles the turn.
                  streamFailure !== undefined
                ) {
                  return false;
                }
                for (const session of sessionsOf(state)) {
                  if (!(session.sessionId in active)) busy.delete(session.sessionId);
                }
                yield* finishLostTurn(state);
                return true;
              }),
            );
            if (settledLostTurn) return yield* cancelStrandedSteers(state);
          }
          if (!reply.value.interrupted && state.active === turn) {
            releaseInterruptAttempt();
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: OPENCODE_PROVIDER,
              detail: `OpenCode session ${sessionId} had nothing running to stop`,
            });
          }
        },
        (effect, interruptInput) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderAdapterError(cause)
                ? cause
                : new ProviderAdapter.ProviderAdapterInterruptError({
                    driver,
                    providerThreadId: interruptInput.providerThread.id,
                    providerTurnId: interruptInput.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
      awaitBackgroundTasks: Effect.fn("OpenCode2Adapter.awaitBackgroundTasks")(
        function* ({ providerThread, taskIds, awaited, needsUserAction }) {
          const userAction = awaited && needsUserAction === true;
          const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
          const state = nativeThreadId == null ? undefined : threads.get(nativeThreadId);
          if (state === undefined) return { matched: [] };
          const sessions = sessionsOf(state);
          const matched = [...new Set(taskIds)].filter((taskId) => {
            const shell = shells.get(taskId);
            return shell === undefined
              ? wakeLaunchingShell(state, taskId) !== undefined
              : shell.running && sessions.includes(shell.state);
          });
          if (matched.length === 0) return { matched };
          for (const taskId of matched) {
            const shell = shells.get(taskId);
            if (shell === undefined) {
              const wake = wakeLaunchingShell(state, taskId)!;
              if (awaited) wake.awaited.add(taskId);
              else wake.awaited.delete(taskId);
              if (userAction) wake.needsUserAction.add(taskId);
              else wake.needsUserAction.delete(taskId);
              continue;
            }
            shell.awaited = awaited;
            shell.needsUserAction = userAction;
            yield* syncRosterAncestors(shell.state);
          }
          return { matched };
        },
        (effect) => effect.pipe(lock.withPermit),
      ),
      stopTask: Effect.fn("OpenCode2Adapter.stopTask")(function* ({ providerThread, taskId }) {
        const shell = shells.get(taskId);
        const state =
          providerThread.nativeThreadRef == null
            ? undefined
            : threads.get(providerThread.nativeThreadRef.nativeId ?? "");
        if (state === undefined) return;
        const sessions = sessionsOf(state);
        const script = sessions.find((session) => session.scriptJobs.has(taskId));
        if (!script && (shell === undefined || !sessions.includes(shell.state))) return;
        yield* lock.withPermit(script ? stopScript(script, taskId) : stopShell(taskId)).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: script
                  ? "Could not stop the OpenCode script."
                  : "Could not stop the OpenCode shell.",
                cause,
              }),
          ),
        );
      }),
      subagentOutcome: Effect.fn("OpenCode2Adapter.subagentOutcome")(function* ({
        providerThread,
        subagentId,
        nativeThreadId,
        startedAt,
      }) {
        const owner = threads.get(providerThread.nativeThreadRef?.nativeId ?? "");
        if (
          owner === undefined ||
          owner.leftovers.has(subagentId) ||
          ownerOf(nativeThreadId) !== undefined
        )
          return undefined;
        owner.leftovers.add(subagentId);
        const sessionID = Session.ID.make(nativeThreadId);
        // Asked again rather than told by an event, which a dropped stream would lose. A failed
        // read says nothing about the subagent, so after minutes of them the next load asks.
        const data = yield* Effect.gen(function* () {
          if (threads.get(owner.sessionId) !== owner) return null;
          if (nativeThreadId in (yield* client.session.active())) return undefined;
          return yield* OpenCode2Client.paginate(
            { sessionID, order: "desc" as const, limit: 100 },
            client.message.list,
          ).pipe(
            Stream.takeUntil((message) => DateTime.isLessThan(message.time.created, startedAt)),
            Stream.runCollect,
          );
        }).pipe(
          Effect.timeout(RECONCILE_TIMEOUT),
          Effect.catchTags({ SessionNotFoundError: () => Effect.succeed([]) }),
          Effect.retry(Schedule.spaced("2 seconds").pipe(Schedule.upTo({ duration: "5 minutes" }))),
          Effect.repeat({
            schedule: Schedule.spaced("2 seconds"),
            until: (read) => read !== undefined,
          }),
          Effect.catch((cause) =>
            Effect.logWarning("Could not read how an OpenCode subagent ended.", cause).pipe(
              Effect.as(null),
            ),
          ),
          Effect.ensuring(Effect.sync(() => owner.leftovers.delete(subagentId))),
        );
        if (data == null || threads.get(owner.sessionId) !== owner) return undefined;
        const index = data.findLastIndex(
          (message) =>
            message.type === "idle" &&
            DateTime.isGreaterThanOrEqualTo(message.time.created, startedAt),
        );
        const idle = data[index];
        const ended = idle?.type === "idle" ? idle : undefined;
        const answer = ended && data.slice(index).find((message) => message.type === "assistant");
        return {
          // Without an idle item, OpenCode was cut off or cannot tell how the run ended.
          status:
            ended?.outcome === "succeeded"
              ? "completed"
              : ended?.outcome === "failed"
                ? "failed"
                : "cancelled",
          completedAt: ended?.time.created ?? (yield* DateTime.now),
          result: answer === undefined ? null : textOf(answer.content),
        } satisfies ProviderAdapter.ProviderAdapterSubagentOutcome;
      }),
      unloadThread: Effect.fn("OpenCode2Adapter.unloadThread")(function* ({ providerThread }) {
        const nativeId = providerThread.nativeThreadRef?.nativeId;
        const state = nativeId == null ? undefined : threads.get(nativeId);
        if (
          nativeId == null ||
          state === undefined ||
          state.active !== undefined ||
          state.stopDuringReconnect > 0 ||
          hasBackground(state) ||
          state.lostTasks.length > 0
        ) {
          return;
        }
        // OpenCode answers a stopped command with a new turn, which only a loaded thread cancels.
        yield* Effect.sync(() =>
          sessionsOf(state).every((session) => session.stoppedChildren.size === 0),
        ).pipe(
          Effect.repeat({ until: (value) => value, schedule: Schedule.spaced("50 millis") }),
          Effect.timeoutOption("5 seconds"),
        );
        if (
          state.active !== undefined ||
          state.stopDuringReconnect > 0 ||
          hasBackground(state) ||
          !ownedBy(nativeId, providerThread.appThreadId)
        ) {
          return;
        }
        threads.delete(nativeId);
        for (const [child, owner] of childOwners) {
          if (owner !== state) continue;
          childOwners.delete(child);
          threads.delete(child);
        }
        // Together: OpenCode can hold back every removal in a directory, and an unload is cut short.
        const [, stranded] = yield* Effect.all(
          [
            state.mcp !== undefined && releaseMcp(state, state.mcp)
              ? removeMcp(state.mcp)
              : Effect.void,
            Effect.filter(
              state.userMcp.filter((mcp) => releaseMcp(state, mcp)),
              (mcp) => removeMcp(mcp).pipe(Effect.map((removed) => !removed)),
              { concurrency: 8 },
            ),
          ],
          { concurrency: 2 },
        );
        strandedUserMcp.push(...stranded);
      }),
      respondToRuntimeRequest: Effect.fn("OpenCode2Adapter.respondToRuntimeRequest")(
        function* (requestInput) {
          const entry = pending.get(requestInput.requestId);
          if (entry === undefined || entry.answering) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `No pending OpenCode request ${requestInput.requestId}`,
            });
          }
          const { decision, answers } = requestInput;
          const { native } = entry;
          if (native.type === "permission" && decision === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `OpenCode approval request ${requestInput.requestId} requires a decision`,
            });
          }
          entry.answering = true;
          // Native always grants persist in the asking subagent's project, not its parent's.
          const asker = threads.get(entry.sessionId) ?? entry.state;
          if (
            native.type === "permission" &&
            (decision === "acceptForSession" || decision === "acceptAlways")
          ) {
            const state = asker;
            for (const resource of native.save) {
              if (
                !state.grants.some(
                  (grant) => grant.action === native.action && grant.resource === resource,
                )
              ) {
                state.grants.push({ action: native.action, resource, effect: "allow" });
              }
            }
            yield* writeRules(state, rootOf(state).policy).pipe(Effect.ignore({ log: true }));
          }
          const sessionID = Session.ID.make(entry.sessionId);
          if (native.type === "permission" && decision === "decline") {
            yield* noteDecline(entry.sessionId, native);
          }
          const hasFormAnswer =
            answers !== undefined && decision !== "decline" && decision !== "cancel";
          const delivered = yield* native.type === "permission"
            ? deliver(
                client.permission
                  .reply({
                    sessionID,
                    requestID: Permission.ID.make(native.id),
                    decision: decision !== undefined && approves(decision) ? "once" : "reject",
                    ...(decision === "decline" ? { message: DECLINED } : {}),
                  })
                  .pipe(Effect.catchTags(permissionGone)),
              )
            : deliver(
                (!hasFormAnswer
                  ? client.session.form.cancel({
                      sessionID: entry.sessionId,
                      formID: Form.ID.make(native.id),
                      // Without a message OpenCode aborts the step, and a background subagent never reports.
                      ...(asker.subagent === undefined ? {} : { message: DISMISSED }),
                    })
                  : client.session.form.reply({
                      sessionID: entry.sessionId,
                      formID: Form.ID.make(native.id),
                      answer: formAnswer(native.form, answers),
                    })
                ).pipe(Effect.catchTags(formGone)),
              );
          yield* forgetRequest(entry);
          if (!delivered) {
            yield* abandonRequest(asker, "answer not delivered");
            if (native.type === "form" && hasFormAnswer) {
              return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                driver,
                requestId: requestInput.requestId,
              });
            }
          }
        },
        (effect, requestInput) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderAdapterError(cause)
                ? cause
                : new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                    driver,
                    requestId: requestInput.requestId,
                    cause,
                  }),
            ),
          ),
      ),
      readThreadSnapshot: Effect.fn("OpenCode2Adapter.readThreadSnapshot")(
        function* ({ providerThread }) {
          const sessionId = yield* sessionIdOf(providerThread);
          return yield* snapshotOf(providerThread, sessionId);
        },
        (effect, { providerThread }) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderAdapterError(cause)
                ? cause
                : new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                    driver,
                    providerThreadId: providerThread.id,
                    cause,
                  }),
            ),
          ),
      ),
      rollbackThread: Effect.fn("OpenCode2Adapter.rollbackThread")(
        function* (rollbackInput) {
          const { providerThread, target } = rollbackInput;
          const sessionId = yield* sessionIdOf(providerThread);
          yield* ensureQuiet(sessionId, "roll back");
          if (!threads.has(sessionId)) {
            yield* runtime.resumeThread({ providerThread });
            yield* ensureQuiet(sessionId, "roll back");
          }
          const boundary = yield* boundaryAfter(
            sessionId,
            rollbackInput.providerThreadTurns,
            providerThread.id,
            target.type === "provider_turn" ? target.providerTurn : undefined,
            "rollback",
          );
          if (boundary !== null) {
            yield* rollBackTo(sessionId, SessionMessage.ID.make(boundary));
          }
          return yield* rolledBack(providerThread, sessionId, boundary !== null);
        },
        (effect, rollbackInput) =>
          effect.pipe(
            exclusive(rollbackInput.providerThread),
            Effect.mapError((cause) =>
              isProviderAdapterError(cause)
                ? cause
                : new ProviderAdapter.ProviderAdapterRollbackThreadError({
                    driver,
                    providerThreadId: rollbackInput.providerThread.id,
                    checkpointId: rollbackInput.target.checkpointId,
                    cause,
                  }),
            ),
          ),
      ),
      forkThread: Effect.fn("OpenCode2Adapter.forkThread")(
        function* (forkInput) {
          const source = forkInput.sourceProviderThread;
          const sourceId = yield* sessionIdOf(source);
          const quiet = yield* Effect.cached(ensureQuiet(sourceId, "fork", forkInput.sourceBusy));
          // Recovering a lost Stop clears the active turn, whose start may be newer than T3's copy.
          const active = threads.get(sourceId)?.active;
          // Recover a lost Stop even when lookup fails. Only an unbounded fork requires quiet.
          if (active?.interrupted) yield* quiet.pipe(Effect.ignore);
          const activeTurn = active?.providerTurn;
          const baseTurns = forkInput.sourceProviderTurns ?? [];
          const sourceTurns =
            activeTurn !== undefined && activeTurn.providerThreadId === source.id
              ? baseTurns.some((turn) => turn.id === activeTurn.id)
                ? baseTurns.map((turn) => (turn.id === activeTurn.id ? activeTurn : turn))
                : [...baseTurns, activeTurn]
              : baseTurns;
          const selected =
            forkInput.providerTurnId === undefined
              ? undefined
              : sourceTurns.find((turn) => turn.id === forkInput.providerTurnId);
          if (forkInput.providerTurnId !== undefined && selected === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: OPENCODE_PROVIDER,
              detail: `OpenCode fork boundary turn ${forkInput.providerTurnId} was not found`,
            });
          }
          const before =
            selected === undefined
              ? null
              : yield* boundaryAfter(sourceId, sourceTurns, source.id, selected, "fork");
          // A report can reach OpenCode ahead of the running turn's prompt while that lookup waits.
          if (
            active !== undefined &&
            before === active.promptId &&
            (active.awaitingFirstMessage || promptOf(active.providerTurn) !== before)
          ) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: OPENCODE_PROVIDER,
              detail: "The OpenCode source changed during the fork.",
            });
          }
          if (before === null) {
            yield* quiet;
            if (forkInput.sourceAdvanced && (yield* forkInput.sourceAdvanced)) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: OPENCODE_PROVIDER,
                detail: "The OpenCode source changed during the fork.",
              });
            }
          }
          const forked = yield* client.session.fork({
            sessionID: Session.ID.make(sourceId),
            ...(before === null ? {} : { before: SessionMessage.ID.make(before) }),
          });
          const createdAt = yield* DateTime.now;
          const providerThread: OrchestrationV2ProviderThread = {
            id: idAllocator.derive.providerThread({ driver, nativeThreadId: forked.id }),
            driver,
            providerInstanceId: instanceId,
            providerSessionId: input.providerSessionId,
            appThreadId: forkInput.targetThreadId,
            ownerNodeId: forkInput.ownerNodeId ?? null,
            nativeThreadRef: ref(forked.id),
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: {
              providerThreadId: source.id,
              ...(forkInput.providerTurnId === undefined
                ? {}
                : { providerTurnId: forkInput.providerTurnId }),
            },
            createdAt,
            updatedAt: createdAt,
          };
          // Forks inherit source worktrees and skip initial resume; relocate to the destination now.
          const cwd = forkInput.runtimePolicy?.cwd;
          const state = register(providerThread, forked, cwd ?? forked.location.directory);
          yield* writeRules(state, forkInput.runtimePolicy ?? state.policy);
          if (cwd != null && forked.location.directory !== cwd) {
            yield* client.session.move({
              sessionID: Session.ID.make(forked.id),
              directory: AbsolutePath.make(cwd),
            });
          }
          return state.providerThread;
        },
        (effect, forkInput) =>
          effect.pipe(
            exclusive(forkInput.sourceProviderThread),
            Effect.mapError((cause) =>
              isProviderAdapterError(cause)
                ? cause
                : new ProviderAdapter.ProviderAdapterForkThreadError({
                    driver,
                    providerThreadId: forkInput.sourceProviderThread.id,
                    cause,
                  }),
            ),
          ),
      ),
    };
    return runtime;
  });

  return ProviderAdapter.ProviderAdapter.of({
    instanceId,
    driver,
    getCapabilities: Effect.fn("OpencodeAdapter.getCapabilities")(function () {
      return Effect.succeed({
        ...OpenCode2ProviderCapabilities,
        turns: {
          ...OpenCode2ProviderCapabilities.turns,
          ...(nativeGoalSupport === undefined ? {} : { supportsNativeGoals: nativeGoalSupport }),
        },
      });
    }),
    planSelectionTransition: Effect.fn("OpencodeAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    readSteers: Effect.fn("OpenCode2Adapter.readSteers")(
      function* ({ providerThread, steers }) {
        const sessionId = providerThread.nativeThreadRef?.nativeId;
        if (sessionId == null) return [];
        // A steer OpenCode has not read is in its inbox, not its messages.
        const read = yield* server.withConnection(({ client }) =>
          Effect.filter(steers, ({ messageId }) =>
            client.session.message
              .get({
                sessionID: Session.ID.make(sessionId),
                messageID: steerPromptId(sessionId, messageId),
              })
              .pipe(
                Effect.as(true),
                Effect.catchTags({
                  MessageNotFoundError: () => Effect.succeed(false),
                  SessionNotFoundError: () => Effect.succeed(false),
                }),
              ),
          ),
        );
        return read.map(({ messageId }) => messageId);
      },
      // Startup waits for this, and it can start a server.
      Effect.timeout(REQUEST_REPLY_TIMEOUT),
      Effect.catch((error) =>
        Effect.logWarning("Could not check which steers OpenCode read.").pipe(
          Effect.annotateLogs({ errorTag: error._tag }),
          Effect.as([]),
        ),
      ),
    ),
    // The session borrows the instance's server for as long as it is open, so a
    // spawned server is not idle-stopped under a long tool call.
    openSession: Effect.fn("OpenCode2Adapter.borrowAndOpenSession")(
      function* (input) {
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer((exit) => Scope.close(scope, exit));
        const connection = yield* borrow.pipe(Effect.provideService(Scope.Scope, scope));
        return yield* openSession(input, { connection, scope });
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        ),
    ),
  });
});
