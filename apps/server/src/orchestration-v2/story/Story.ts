import {
  type ChatAttachment,
  CommandId,
  EventId,
  MessageId,
  type ManagedPolicyDocument,
  type ModelSelection,
  NodeId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  PlanId,
  ProjectId,
  type ProviderApprovalDecision,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInteractionMode,
  type ProviderRequestKind,
  type ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  type ProviderUserInputAnswers,
  type RunId,
  type RuntimeMode,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "../Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as EventSink from "../EventSink.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "../ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "../ProviderSessionManager.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";

const StepReportSchema = Schema.Struct({
  step: Schema.Number,
  kind: Schema.String,
  status: Schema.Literals(["passed", "failed", "not-run"]),
  summary: Schema.String,
});
type StepReport = typeof StepReportSchema.Type;

class StoryFailure extends Schema.TaggedError<StoryFailure>()("StoryFailure", {
  step: Schema.Number,
  message: Schema.String,
  reason: Schema.String,
  steps: Schema.Array(StepReportSchema),
  events: Schema.Record(Schema.String, Schema.Array(Schema.String)),
}) {}

class StepFailed extends Schema.TaggedError<StepFailed>()("StepFailed", {
  step: Schema.Number,
  message: Schema.String,
  atEnd: Schema.optional(Schema.Boolean),
  expected: Schema.optional(Schema.String),
  actual: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
}) {}

export type ProviderOpName =
  | "startTurn"
  | "steerTurn"
  | "interruptTurn"
  | "respondToRuntimeRequest"
  | "rollbackThread"
  | "applyModelSelection"
  | "applyThreadTitle"
  | "forkThread"
  | "stopSubagent"
  | "unloadThread";

export interface ProviderOp<
  Name extends ProviderOpName = ProviderOpName,
  Args = unknown,
  Success = unknown,
> {
  readonly _tag: "ProviderOp";
  readonly op: Name;
  readonly instanceId?: ProviderInstanceId;
  readonly "~args"?: Args;
  readonly "~success"?: Success;
}

export interface StartTurnCallView {
  readonly instanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly model: string;
  readonly providerThreadId: ProviderThreadId;
  readonly raw: ProviderAdapter.ProviderAdapterV2TurnInput;
}

export interface SteerTurnCallView {
  readonly instanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly raw: ProviderAdapter.ProviderAdapterV2SteerInput;
}

export interface InterruptTurnCallView {
  readonly instanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly requestRuntimeRestart: boolean | undefined;
  readonly raw: ProviderAdapter.ProviderAdapterV2InterruptInput;
}

export interface RespondRuntimeRequestCallView {
  readonly instanceId: ProviderInstanceId;
  readonly requestId: RuntimeRequestId;
  readonly decision: ProviderApprovalDecision | undefined;
  readonly feedback: string | undefined;
  readonly answers: ProviderUserInputAnswers | undefined;
  readonly raw: ProviderAdapter.ProviderAdapterV2RuntimeRequestResponseInput;
}

export interface ApplyModelSelectionCallView {
  readonly instanceId: ProviderInstanceId;
  readonly providerThreadId: ProviderThreadId;
  readonly modelSelection: ModelSelection;
  readonly model: string;
}

export interface ApplyThreadTitleCallView {
  readonly instanceId: ProviderInstanceId;
  readonly providerThreadId: ProviderThreadId;
  readonly title: string;
}

export interface StopSubagentCallView {
  readonly instanceId: ProviderInstanceId;
  readonly providerThreadId: ProviderThreadId;
  readonly nativeTaskId: string;
}

export interface UnloadThreadCallView {
  readonly instanceId: ProviderInstanceId;
  readonly providerThreadId: ProviderThreadId;
  readonly archive: boolean | undefined;
}

export interface RollbackThreadCallView {
  readonly instanceId: ProviderInstanceId;
  readonly threadId: ThreadId | null;
  readonly providerThreadId: ProviderThreadId;
  readonly target: ProviderAdapter.ProviderAdapterV2RollbackTarget;
  readonly turnCount: number;
}

export interface ForkThreadCallView {
  readonly instanceId: ProviderInstanceId;
  readonly sourceProviderThreadId: ProviderThreadId;
  readonly targetThreadId: ThreadId;
}

export interface ProviderOpMap {
  readonly startTurn: ProviderOp<"startTurn", StartTurnCallView, void>;
  readonly steerTurn: ProviderOp<"steerTurn", SteerTurnCallView, void>;
  readonly interruptTurn: ProviderOp<"interruptTurn", InterruptTurnCallView, void>;
  readonly respondToRuntimeRequest: ProviderOp<
    "respondToRuntimeRequest",
    RespondRuntimeRequestCallView,
    void
  >;
  readonly rollbackThread: ProviderOp<
    "rollbackThread",
    RollbackThreadCallView,
    ProviderAdapter.ProviderAdapterV2ThreadSnapshot
  >;
  readonly applyModelSelection: ProviderOp<
    "applyModelSelection",
    ApplyModelSelectionCallView,
    void
  >;
  readonly applyThreadTitle: ProviderOp<"applyThreadTitle", ApplyThreadTitleCallView, void>;
  readonly forkThread: ProviderOp<
    "forkThread",
    ForkThreadCallView,
    OrchestrationV2ProviderThread | void
  >;
  readonly stopSubagent: ProviderOp<
    "stopSubagent",
    StopSubagentCallView,
    void | ProviderAdapter.ProviderAdapterV2SubagentOutcome
  >;
  readonly unloadThread: ProviderOp<"unloadThread", UnloadThreadCallView, void>;
}

function makeProviderOps(instanceId?: ProviderInstanceId): ProviderOpMap {
  const op = <Name extends ProviderOpName, Args, Success = void>(
    name: Name,
  ): ProviderOp<Name, Args, Success> => ({
    _tag: "ProviderOp",
    op: name,
    ...(instanceId === undefined ? {} : { instanceId }),
  });
  return {
    startTurn: op("startTurn"),
    steerTurn: op("steerTurn"),
    interruptTurn: op("interruptTurn"),
    respondToRuntimeRequest: op("respondToRuntimeRequest"),
    rollbackThread: op("rollbackThread"),
    applyModelSelection: op("applyModelSelection"),
    applyThreadTitle: op("applyThreadTitle"),
    forkThread: op("forkThread"),
    stopSubagent: op("stopSubagent"),
    unloadThread: op("unloadThread"),
  };
}

export interface StoryProviderConfig {
  readonly driver?: string;
  readonly capabilities?: Partial<
    Omit<OrchestrationV2ProviderCapabilities, "turns" | "threads" | "sessions">
  > & {
    readonly turns?: Partial<OrchestrationV2ProviderCapabilities["turns"]>;
    readonly threads?: Partial<OrchestrationV2ProviderCapabilities["threads"]>;
    readonly sessions?: Partial<OrchestrationV2ProviderCapabilities["sessions"]>;
  };
  readonly planSelectionTransition?: ProviderAdapter.ProviderAdapterV2["Service"]["planSelectionTransition"];
  readonly needsOwnTurn?: ProviderAdapter.ProviderAdapterV2["Service"]["needsOwnTurn"];
  readonly hasPendingBackgroundWorkForThread?: ProviderAdapter.ProviderAdapterV2SessionRuntime["hasPendingBackgroundWorkForThread"];
}

export interface StoryOptions {
  readonly name?: string;
  readonly providers?: Readonly<Record<string, StoryProviderConfig>>;
  readonly defaultModel?: ModelSelection;
  readonly managedPolicy?: ManagedPolicyDocument;
  readonly threadGroupsEnabled?: boolean;
  readonly runContinuationWorker?: boolean;
  readonly continueThreadsAfterServerUpdate?: boolean;
  /** Allow failed outbox effects at the end of the story (for testing permanent effect failures). */
  readonly allowOutboxFailures?: boolean;
}

export interface StoryContext {
  readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly worker: EffectWorker.OrchestrationEffectWorkerV2["Service"];
  readonly sessions: ProviderSessionManager.ProviderSessionManagerV2["Service"];
  readonly recovery: ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService["Service"];
  readonly sql: SqlClient.SqlClient;
  readonly defaultModel: ModelSelection;
  readonly defaultProjectId: ProjectId;
  readonly nextCommandId: (prefix?: string) => CommandId;
  readonly nextMessageId: (prefix?: string) => MessageId;
  readonly nextEventId: (prefix?: string) => EventId;
  readonly resolveThreadId: (threadId: ThreadId) => ThreadId;
  readonly bindThreadAlias: (alias: ThreadId, actual: ThreadId) => void;
  readonly latestTurnFor: (threadId: ThreadId) => LatestTurnInfo | undefined;
}

interface LatestTurnInfo {
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly providerSessionId: ProviderSessionId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly runId: RunId;
  readonly attemptId: ProviderAdapter.ProviderAdapterV2TurnInput["attemptId"];
  readonly rootNodeId: NodeId;
  readonly ordinal: ProviderAdapter.ProviderAdapterV2TurnInput["providerTurnOrdinal"];
  readonly runOrdinal: ProviderAdapter.ProviderAdapterV2TurnInput["runOrdinal"];
  readonly startedAt: DateTime.Utc;
  readonly messageId: MessageId;
}

export interface CommandBuilder {
  readonly _tag: "CommandBuilder";
  readonly label: string;
  readonly threadId: ThreadId;
  readonly build: (ctx: StoryContext) => Effect.Effect<OrchestrationV2Command, StepFailed>;
  readonly onCommitted?: (
    ctx: StoryContext,
    storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>,
  ) => void;
}

export interface ProviderEventBuilder {
  readonly _tag: "ProviderEventBuilder";
  readonly label: string;
  readonly threadId: ThreadId;
  readonly instanceId?: ProviderInstanceId;
  readonly build: (ctx: StoryContext) => Effect.Effect<
    {
      readonly events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>;
      readonly awaitEvent?: (event: OrchestrationV2DomainEvent) => boolean;
      readonly settlesInterrupt?: boolean;
    },
    StepFailed
  >;
}

export type ProviderErrorBuilder =
  | ProviderAdapter.ProviderAdapterV2Error
  | ((call: PendingCall) => ProviderAdapter.ProviderAdapterV2Error);

export type EventMatcher =
  | OrchestrationV2DomainEvent["type"]
  | { readonly type: OrchestrationV2DomainEvent["type"]; readonly [key: string]: unknown }
  | ((event: OrchestrationV2DomainEvent) => boolean);

export type RunStatusSpec = OrchestrationV2Run["status"] | `${OrchestrationV2Run["status"]}:held`;

export type Step =
  | { readonly _tag: "Given"; readonly steps: ReadonlyArray<Step> }
  | {
      readonly _tag: "GivenEvents";
      readonly threadId: ThreadId;
      readonly build: (
        ctx: StoryContext,
      ) => Effect.Effect<ReadonlyArray<OrchestrationV2DomainEvent>, StepFailed>;
      readonly label: string;
    }
  | {
      readonly _tag: "When";
      readonly command: OrchestrationV2Command | CommandBuilder;
    }
  | {
      readonly _tag: "Rejected";
      readonly expected: string | Record<string, unknown> | ((error: unknown) => void);
    }
  | {
      readonly _tag: "Events";
      readonly threadId: ThreadId;
      readonly matchers: ReadonlyArray<EventMatcher>;
      readonly exact: boolean;
    }
  | {
      readonly _tag: "Call";
      readonly tag: string | undefined;
      readonly op: ProviderOp;
      readonly args: Record<string, unknown> | undefined;
    }
  | {
      readonly _tag: "Answer";
      readonly tag: string | undefined;
      readonly op: ProviderOp;
      readonly mode: "succeed" | "fail" | "die";
      readonly value: unknown;
    }
  | {
      readonly _tag: "Emit";
      readonly event: ProviderEventBuilder;
    }
  | {
      readonly _tag: "Projection";
      readonly threadId: ThreadId;
      readonly expected:
        | Record<string, unknown>
        | ((projection: OrchestrationV2ThreadProjection) => void);
    }
  | {
      readonly _tag: "Runs";
      readonly threadId: ThreadId;
      readonly expected: ReadonlyArray<RunStatusSpec>;
    }
  | {
      readonly _tag: "Advance";
      readonly by: Duration.Input;
    }
  | {
      readonly _tag: "Reconcile";
      readonly trigger: "startup" | "shutdown";
      readonly abortInFlightCalls?: boolean;
    }
  | {
      readonly _tag: "Action";
      readonly label: string;
      readonly run: (ctx: StoryContext) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
    };

interface WorkerState {
  readonly id: number;
  fiber: Fiber.Fiber<unknown, unknown> | undefined;
  parked: boolean;
  awaitingConfirmationThreadId: ThreadId | undefined;
  awaitingConfirmationUntilMs: number | undefined;
  done: boolean;
}

const CurrentStoryWorker = Context.Reference<WorkerState | undefined>(
  "t3/orchestration-v2/story/CurrentStoryWorker",
  { defaultValue: () => undefined },
);

interface PendingCall {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly op: ProviderOpName;
  readonly args: Record<string, unknown>;
  readonly deferred: Deferred.Deferred<unknown, ProviderAdapter.ProviderAdapterV2Error>;
  readonly worker: WorkerState | undefined;
  readonly threadId: ThreadId | undefined;
  tag: string | undefined;
  expected: boolean;
}

const normalize = (value: unknown): unknown => {
  if (value instanceof RegExp) return value;
  if (DateTime.isDateTime(value)) return DateTime.formatIso(value);
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (key === "raw") continue;
      out[key] = normalize((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
};

const show = (value: unknown) =>
  JSON.stringify(normalize(value), (_k, v) => (v instanceof RegExp ? String(v) : v));

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

const brief = (value: unknown, depth = 0): string => {
  if (value instanceof RegExp) return String(value);
  if (DateTime.isDateTime(value)) return DateTime.formatIso(value);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return JSON.stringify(clip(value, 32));
  if (value === null || typeof value !== "object") return String(value);
  if (Array.isArray(value)) {
    return depth > 0 ? `[${value.length}]` : `[${value.map((v) => brief(v, 1)).join(", ")}]`;
  }
  if (depth > 1) return "{…}";
  const record = value as Record<string, unknown>;
  const fields = Object.keys(record)
    .filter((key) => key !== "raw" && record[key] !== undefined)
    .map((key) => `${key}: ${brief(record[key], depth + 1)}`);
  return fields.length > 0 ? `{ ${fields.join(", ")} }` : "{}";
};

const summarize = (value: unknown) => clip(brief(value), 84);

const partial = (expected: unknown, actual: unknown): boolean => {
  if (expected instanceof RegExp) {
    return typeof actual === "string" && expected.test(actual);
  }
  const e = normalize(expected);
  const a = normalize(actual);
  if (e !== null && typeof e === "object" && !Array.isArray(e)) {
    if (a === null || typeof a !== "object") return false;
    const eObj = e as Record<string, unknown>;
    const aObj = a as Record<string, unknown>;
    return Object.keys(eObj).every((key) => partial(eObj[key], aObj[key]));
  }
  return show(e) === show(a);
};

const matchesEvent = (matcher: EventMatcher, event: OrchestrationV2DomainEvent): boolean => {
  if (typeof matcher === "string") return event.type === matcher;
  if (typeof matcher === "function") return matcher(event);
  if (event.type !== matcher.type) return false;
  const { type: _type, ...rest } = matcher;
  if (Object.keys(rest).length === 0) return true;
  if ("payload" in event && partial(rest, event.payload)) return true;
  return partial(rest, event);
};

const describeOp = (tag: string | undefined, op: ProviderOp) =>
  `${tag === undefined ? "" : `"${tag}" `}${op.instanceId === undefined ? "Provider" : op.instanceId}.${op.op}`;

const isCommandBuilder = (cmd: OrchestrationV2Command | CommandBuilder): cmd is CommandBuilder =>
  "_tag" in cmd && cmd._tag === "CommandBuilder";

const commandThreadId = (cmd: OrchestrationV2Command | CommandBuilder): ThreadId | undefined => {
  if (isCommandBuilder(cmd)) return cmd.threadId;
  if ("threadId" in cmd) return cmd.threadId;
  if ("parentThreadId" in cmd) return cmd.parentThreadId;
  if ("targetThreadId" in cmd) return cmd.targetThreadId;
  return undefined;
};

const describeStep = (s: Step): string => {
  switch (s._tag) {
    case "Given":
      return `${s.steps.length} setup step(s)`;
    case "GivenEvents":
      return `${s.threadId}: ${s.label}`;
    case "When":
      return isCommandBuilder(s.command)
        ? `${s.command.threadId}: ${s.command.label}`
        : s.command.type;
    case "Rejected":
      return typeof s.expected === "function" ? "predicate" : summarize(s.expected);
    case "Events":
      return `${s.threadId}: ${
        s.matchers.length === 0
          ? "nothing new"
          : s.matchers
              .map((m) => (typeof m === "string" ? m : typeof m === "function" ? "<fn>" : m.type))
              .join(", ")
      }`;
    case "Call":
      return `${describeOp(s.tag, s.op)}${s.args === undefined ? "" : ` ${summarize(s.args)}`}`;
    case "Answer":
      return `${describeOp(s.tag, s.op)} → ${
        s.mode === "succeed"
          ? s.value === undefined
            ? "ok"
            : summarize(s.value)
          : s.mode === "fail"
            ? "fail"
            : "die"
      }`;
    case "Emit":
      return `${s.event.threadId}: ${s.event.label}`;
    case "Projection":
      return `${s.threadId}${typeof s.expected === "function" ? "" : `: ${summarize(s.expected)}`}`;
    case "Runs":
      return `${s.threadId}: [${s.expected.join(", ")}]`;
    case "Advance":
      return typeof s.by === "string" ? `+${s.by}` : `+${String(s.by)}`;
    case "Reconcile":
      return s.trigger;
    case "Action":
      return s.label;
  }
};

const renderReport = (
  failure: StepFailed,
  steps: ReadonlyArray<StepReport>,
  events: Readonly<Record<string, ReadonlyArray<string>>>,
  pendingCalls: ReadonlyArray<PendingCall>,
): string => {
  const width = String(Math.max(steps.length, 1)).length;
  const lines: Array<string> = [];
  for (const s of steps) {
    const mark = s.status === "passed" ? "✓" : s.status === "failed" ? "✗" : " ";
    const head = `  ${mark} ${String(s.step).padStart(width)} ${s.kind.padEnd(11)} `;
    const indent = " ".repeat(head.length);
    if (s.status !== "failed") {
      lines.push(head + s.summary);
      continue;
    }
    if (failure.expected !== undefined && failure.actual !== undefined) {
      const label = failure.label === undefined ? "" : `${failure.label}: `;
      lines.push(`${head}${label}expected ${failure.expected}`);
      lines.push(`${indent}${" ".repeat(label.length)}got      ${failure.actual}`);
    } else {
      lines.push(head + s.summary);
    }
    if (failure.detail !== undefined) lines.push(indent + failure.detail);
  }
  if (failure.atEnd) {
    const head = `  ✗ ${" ".repeat(width)} ${"end".padEnd(11)} `;
    const detail = failure.detail?.split("\n") ?? [];
    lines.push(detail.length > 0 ? head + detail[0] : head.trimEnd());
    for (const line of detail.slice(1)) lines.push(" ".repeat(head.length) + line);
  }
  lines.push("  events so far");
  const streams = Object.entries(events);
  if (streams.length === 0) lines.push("    nothing");
  for (const [stream, tags] of streams) {
    lines.push(`    ${stream}: ${tags.length === 0 ? "nothing" : clip(tags.join(" → "), 140)}`);
  }
  if (pendingCalls.length > 0) {
    lines.push("  pending provider calls");
    for (const c of pendingCalls) {
      lines.push(`    ${c.instanceId}.${c.op} ${summarize(c.args)}`);
    }
  }
  return lines.join("\n");
};

const formatRunStatus = (run: OrchestrationV2Run): RunStatusSpec =>
  run.queueHeld === true ? `${run.status}:held` : run.status;

const arraysEqual = <A>(a: ReadonlyArray<A>, b: ReadonlyArray<A>) =>
  a.length === b.length && a.every((item, index) => item === b[index]);

/**
 * Concise builders for `OrchestrationV2Command`, filling in boilerplate ids and defaults from the
 * story context so stories stay focused on behavior.
 */
export const Thread = {
  ref: (id: string): ThreadId => ThreadId.make(id.startsWith("thread:") ? id : `thread:${id}`),

  create: (
    threadId: ThreadId,
    options: {
      readonly title?: string;
      readonly modelSelection?: ModelSelection;
      readonly runtimeMode?: RuntimeMode;
      readonly interactionMode?: ProviderInteractionMode;
      readonly projectId?: ProjectId;
      readonly worktreePath?: string | null;
      readonly createdBy?: "user" | "agent";
      readonly creationSource?: "web" | "mcp" | "provider";
    } = {},
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `thread.create (${options.title ?? threadId})`,
    threadId,
    build: (ctx) =>
      Effect.succeed({
        type: "thread.create",
        commandId: ctx.nextCommandId("create"),
        threadId,
        projectId: options.projectId ?? ctx.defaultProjectId,
        title: options.title ?? threadId,
        modelSelection: options.modelSelection ?? ctx.defaultModel,
        runtimeMode: options.runtimeMode ?? "full-access",
        interactionMode: options.interactionMode ?? "default",
        branch: null,
        worktreePath: options.worktreePath ?? null,
        createdBy: options.createdBy ?? "user",
        creationSource: options.creationSource ?? "web",
      }),
  }),

  send: (
    threadId: ThreadId,
    text: string,
    options: {
      readonly messageId?: MessageId;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
      readonly modelSelection?: ModelSelection;
      readonly createdBy?: "user" | "agent";
      readonly creationSource?: "web" | "mcp" | "provider";
      readonly dispatchMode?: Extract<
        OrchestrationV2Command,
        { readonly type: "message.dispatch" }
      >["dispatchMode"];
      readonly deliveryIntent?: "auto" | "steer" | "restart";
      readonly explicitQueue?: true;
      readonly freshContext?: boolean;
    } = {},
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `send ${JSON.stringify(clip(text, 28))}`,
    threadId,
    build: (ctx) => {
      const tid = ctx.resolveThreadId(threadId);
      return Effect.succeed({
        type: "message.dispatch",
        commandId: ctx.nextCommandId("send"),
        threadId: tid,
        messageId: options.messageId ?? ctx.nextMessageId("msg"),
        text,
        attachments: [...(options.attachments ?? [])],
        ...(options.modelSelection === undefined ? {} : { modelSelection: options.modelSelection }),
        ...(options.deliveryIntent === undefined ? {} : { deliveryIntent: options.deliveryIntent }),
        ...(options.explicitQueue === undefined ? {} : { explicitQueue: options.explicitQueue }),
        ...(options.freshContext === undefined ? {} : { freshContext: options.freshContext }),
        dispatchMode: options.dispatchMode ?? { type: "start_immediately" },
        createdBy: options.createdBy ?? "user",
        creationSource: options.creationSource ?? "web",
      });
    },
  }),

  queue: (
    threadId: ThreadId,
    text: string,
    options: {
      readonly messageId?: MessageId;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
      readonly modelSelection?: ModelSelection;
      readonly createdBy?: "user" | "agent";
      readonly creationSource?: "web" | "mcp" | "provider";
      readonly explicitQueue?: true;
    } = {},
  ): CommandBuilder => ({
    ...Thread.send(threadId, text, {
      ...options,
      dispatchMode: { type: "queue_after_active" },
    }),
    label: `queue ${JSON.stringify(clip(text, 28))}`,
  }),

  steer: (
    threadId: ThreadId,
    text: string,
    options: {
      readonly targetRunId?: RunId;
      readonly messageId?: MessageId;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
      readonly modelSelection?: ModelSelection;
      readonly createdBy?: "user" | "agent";
      readonly creationSource?: "web" | "mcp" | "provider";
      readonly deliveryIntent?: "auto" | "steer" | "restart";
    } = {},
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `steer ${JSON.stringify(clip(text, 28))}`,
    threadId,
    build: Effect.fn("Story.Thread.steer")(function* (ctx) {
      const projection = yield* ctx.orchestrator
        .getThreadProjection(threadId)
        .pipe(Effect.mapError((cause) => new StepFailed({ step: 0, message: String(cause) })));
      const activeRun =
        options.targetRunId ??
        projection.runs.findLast(
          (r) => r.status === "running" || r.status === "starting" || r.status === "waiting",
        )?.id ??
        projection.runs.at(-1)?.id;
      if (activeRun === undefined) {
        return yield* new StepFailed({
          step: 0,
          message: `Thread.steer: ${threadId} has no run to steer`,
        });
      }
      return {
        type: "message.dispatch" as const,
        commandId: ctx.nextCommandId("steer"),
        threadId,
        messageId: options.messageId ?? ctx.nextMessageId("steer"),
        text,
        attachments: [...(options.attachments ?? [])],
        ...(options.modelSelection === undefined ? {} : { modelSelection: options.modelSelection }),
        ...(options.deliveryIntent === undefined ? {} : { deliveryIntent: options.deliveryIntent }),
        dispatchMode: { type: "steer_active" as const, targetRunId: activeRun },
        createdBy: options.createdBy ?? "user",
        creationSource: options.creationSource ?? "web",
      };
    }),
  }),

  restart: (
    threadId: ThreadId,
    text: string,
    options: {
      readonly targetRunId?: RunId;
      readonly messageId?: MessageId;
      readonly modelSelection?: ModelSelection;
    } = {},
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `restart ${JSON.stringify(clip(text, 28))}`,
    threadId,
    build: Effect.fn("Story.Thread.restart")(function* (ctx) {
      const projection = yield* ctx.orchestrator
        .getThreadProjection(threadId)
        .pipe(Effect.mapError((cause) => new StepFailed({ step: 0, message: String(cause) })));
      const activeRun =
        options.targetRunId ??
        projection.runs.findLast((r) => r.status === "running" || r.status === "starting")?.id ??
        projection.runs.at(-1)?.id;
      if (activeRun === undefined) {
        return yield* new StepFailed({
          step: 0,
          message: `Thread.restart: ${threadId} has no run to restart`,
        });
      }
      return {
        type: "message.dispatch" as const,
        commandId: ctx.nextCommandId("restart"),
        threadId,
        messageId: options.messageId ?? ctx.nextMessageId("restart"),
        text,
        attachments: [],
        ...(options.modelSelection === undefined ? {} : { modelSelection: options.modelSelection }),
        dispatchMode: { type: "restart_active" as const, targetRunId: activeRun },
        createdBy: "user" as const,
        creationSource: "web" as const,
      };
    }),
  }),

  stop: (threadId: ThreadId, options: { readonly reason?: string } = {}): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "thread.stop",
    threadId,
    build: (ctx) =>
      Effect.succeed({
        type: "thread.stop",
        commandId: ctx.nextCommandId("stop"),
        threadId: ctx.resolveThreadId(threadId),
        ...(options.reason === undefined ? {} : { reason: options.reason }),
      }),
  }),

  interrupt: (
    threadId: ThreadId,
    options: {
      readonly runId?: RunId;
      readonly reason?: string;
      readonly holdQueue?: boolean;
    } = {},
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "run.interrupt",
    threadId,
    build: Effect.fn("Story.Thread.interrupt")(function* (ctx) {
      const tid = ctx.resolveThreadId(threadId);
      const projection = yield* ctx.orchestrator
        .getThreadProjection(tid)
        .pipe(Effect.mapError((cause) => new StepFailed({ step: 0, message: String(cause) })));
      const runId =
        options.runId ??
        projection.runs.findLast(
          (r) => r.status === "running" || r.status === "starting" || r.status === "waiting",
        )?.id ??
        projection.runs.at(-1)?.id;
      if (runId === undefined) {
        return yield* new StepFailed({
          step: 0,
          message: `Thread.interrupt: ${tid} has no run to interrupt`,
        });
      }
      return {
        type: "run.interrupt" as const,
        commandId: ctx.nextCommandId("interrupt"),
        threadId: tid,
        runId,
        ...(options.reason === undefined ? {} : { reason: options.reason }),
        ...(options.holdQueue === undefined ? {} : { holdQueue: options.holdQueue }),
      };
    }),
  }),

  resumeQueue: (threadId: ThreadId): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "queue.resume",
    threadId,
    build: (ctx) =>
      Effect.succeed({
        type: "queue.resume",
        commandId: ctx.nextCommandId("resume-queue"),
        threadId,
      }),
  }),

  startQueued: (threadId: ThreadId, indexOrRunId: number | RunId = 0): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `queued-run.start (${String(indexOrRunId)})`,
    threadId,
    build: Effect.fn("Story.Thread.startQueued")(function* (ctx) {
      const runId =
        typeof indexOrRunId === "number"
          ? (yield* ctx.orchestrator
              .getThreadProjection(threadId)
              .pipe(
                Effect.mapError((cause) => new StepFailed({ step: 0, message: String(cause) })),
              )).runs.filter((r) => r.status === "queued")[indexOrRunId]?.id
          : indexOrRunId;
      if (runId === undefined) {
        return yield* new StepFailed({
          step: 0,
          message: `Thread.startQueued: no queued run at index ${String(indexOrRunId)}`,
        });
      }
      return {
        type: "queued-run.start" as const,
        commandId: ctx.nextCommandId("start-queued"),
        threadId,
        runId,
      };
    }),
  }),

  promoteQueued: (threadId: ThreadId, indexOrRunId: number | RunId = 0): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `queued-message.promote-to-steer (${String(indexOrRunId)})`,
    threadId,
    build: Effect.fn("Story.Thread.promoteQueued")(function* (ctx) {
      const projection = yield* ctx.orchestrator
        .getThreadProjection(threadId)
        .pipe(Effect.mapError((cause) => new StepFailed({ step: 0, message: String(cause) })));
      const targetRunId =
        projection.runs.findLast((r) => r.status === "running" || r.status === "starting")?.id ??
        projection.runs.at(-1)?.id;
      const queuedRunId =
        typeof indexOrRunId === "number"
          ? projection.runs.filter((r) => r.status === "queued")[indexOrRunId]?.id
          : indexOrRunId;
      if (targetRunId === undefined || queuedRunId === undefined) {
        return yield* new StepFailed({
          step: 0,
          message: `Thread.promoteQueued: missing active or queued run on ${threadId}`,
        });
      }
      return {
        type: "queued-message.promote-to-steer" as const,
        commandId: ctx.nextCommandId("promote-queued"),
        threadId,
        queuedRunId,
        targetRunId,
      };
    }),
  }),

  delegate: (
    parentThreadId: ThreadId,
    task: string,
    options: {
      readonly as?: ThreadId;
      readonly completionWake?: "always" | "settled_only";
      readonly modelSelection?: ModelSelection;
    } = {},
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `delegated_task.request (${clip(task, 28)})`,
    threadId: parentThreadId,
    build: Effect.fn("Story.Thread.delegate")(function* (ctx) {
      const tid = ctx.resolveThreadId(parentThreadId);
      const projection = yield* ctx.orchestrator
        .getThreadProjection(tid)
        .pipe(Effect.mapError((cause) => new StepFailed({ step: 0, message: String(cause) })));
      const parentRun = projection.runs.at(-1);
      if (parentRun === undefined || parentRun.rootNodeId === null) {
        return yield* new StepFailed({
          step: 0,
          message: `Thread.delegate: ${tid} has no run with rootNodeId`,
        });
      }
      return {
        type: "delegated_task.request" as const,
        commandId: ctx.nextCommandId("delegate"),
        parentThreadId: tid,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId,
        task,
        modelSelection: options.modelSelection ?? ctx.defaultModel,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        completionWake: options.completionWake ?? "always",
        createdBy: "agent" as const,
        creationSource: "mcp" as const,
      };
    }),
    ...(options.as === undefined
      ? {}
      : {
          onCommitted: (ctx, storedEvents) => {
            const subagentEvent = storedEvents.find(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.childThreadId !== null,
            );
            if (
              subagentEvent?.event.type === "subagent.updated" &&
              subagentEvent.event.payload.childThreadId !== null
            ) {
              ctx.bindThreadAlias(options.as!, subagentEvent.event.payload.childThreadId);
            }
          },
        }),
  }),

  acknowledgeDelegated: (
    parentThreadId: ThreadId,
    childOrIndex: ThreadId | number = 0,
    options: { readonly observedByRunId?: RunId } = {},
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `delegated_task.acknowledge (${String(childOrIndex)})`,
    threadId: parentThreadId,
    build: Effect.fn("Story.Thread.acknowledgeDelegated")(function* (ctx) {
      const tid = ctx.resolveThreadId(parentThreadId);
      const projection = yield* ctx.orchestrator
        .getThreadProjection(tid)
        .pipe(Effect.mapError((cause) => new StepFailed({ step: 0, message: String(cause) })));
      const task =
        typeof childOrIndex === "number"
          ? projection.subagents[childOrIndex]
          : projection.subagents.find(
              (candidate) => candidate.childThreadId === ctx.resolveThreadId(childOrIndex),
            );
      const observedByRunId = options.observedByRunId ?? projection.runs.at(-1)?.id;
      if (task === undefined || observedByRunId === undefined) {
        return yield* new StepFailed({
          step: 0,
          message: `Thread.acknowledgeDelegated: no matching delegated task (${String(childOrIndex)}) on ${tid}`,
        });
      }
      return {
        type: "delegated_task.completion-delivery.acknowledge" as const,
        commandId: ctx.nextCommandId("ack-delegated"),
        parentThreadId: tid,
        taskId: task.id,
        observedByRunId,
      };
    }),
  }),

  disposeDelegated: (
    parentThreadId: ThreadId,
    childOrIndex: ThreadId | number = 0,
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `delegated_task.dispose (${String(childOrIndex)})`,
    threadId: parentThreadId,
    build: Effect.fn("Story.Thread.disposeDelegated")(function* (ctx) {
      const tid = ctx.resolveThreadId(parentThreadId);
      const projection = yield* ctx.orchestrator
        .getThreadProjection(tid)
        .pipe(Effect.mapError((cause) => new StepFailed({ step: 0, message: String(cause) })));
      const task =
        typeof childOrIndex === "number"
          ? projection.subagents[childOrIndex]
          : projection.subagents.find(
              (candidate) => candidate.childThreadId === ctx.resolveThreadId(childOrIndex),
            );
      if (task === undefined) {
        return yield* new StepFailed({
          step: 0,
          message: `Thread.disposeDelegated: no matching delegated task (${String(childOrIndex)}) on ${tid}`,
        });
      }
      return {
        type: "delegated_task.completion-delivery.dispose" as const,
        commandId: ctx.nextCommandId("dispose-delegated"),
        parentThreadId: tid,
        taskId: task.id,
      };
    }),
  }),

  respond: (
    threadId: ThreadId,
    requestId: string,
    input: {
      readonly decision?: ProviderApprovalDecision;
      readonly answers?: ProviderUserInputAnswers;
      readonly feedback?: string;
    },
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `runtime-request.respond (${requestId})`,
    threadId,
    build: (ctx) =>
      Effect.succeed({
        type: "runtime-request.respond",
        commandId: ctx.nextCommandId("respond"),
        threadId,
        requestId: RuntimeRequestId.make(requestId),
        ...(input.decision === undefined ? {} : { decision: input.decision }),
        ...(input.answers === undefined ? {} : { answers: input.answers }),
        ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
      }),
  }),

  setModel: (threadId: ThreadId, modelSelection: ModelSelection): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `setModel (${modelSelection.instanceId}/${modelSelection.model})`,
    threadId,
    build: (ctx) =>
      Effect.succeed({
        type: "thread.model-selection.set",
        commandId: ctx.nextCommandId("set-model"),
        threadId,
        modelSelection,
      }),
  }),

  switchProvider: (threadId: ThreadId, modelSelection: ModelSelection): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `provider.switch (${modelSelection.instanceId}/${modelSelection.model})`,
    threadId,
    build: (ctx) =>
      Effect.succeed({
        type: "provider.switch",
        commandId: ctx.nextCommandId("switch-provider"),
        threadId,
        modelSelection,
      }),
  }),

  watchPr: (threadId: ThreadId, number: number): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `watchPr (#${number})`,
    threadId,
    build: (ctx) =>
      Effect.succeed({
        type: "thread.pull-request.watch",
        commandId: ctx.nextCommandId("watch-pr"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number,
        watching: true,
        link: { url: `https://github.com/pingdotgg/t3code/pull/${number}`, source: "agent" },
      }),
  }),

  archive: (threadId: ThreadId): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "thread.archive",
    threadId,
    build: (ctx) =>
      Effect.succeed({
        type: "thread.archive",
        commandId: ctx.nextCommandId("archive"),
        threadId,
      }),
  }),

  unarchive: (threadId: ThreadId): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "thread.unarchive",
    threadId,
    build: (ctx) =>
      Effect.succeed({
        type: "thread.unarchive",
        commandId: ctx.nextCommandId("unarchive"),
        threadId,
      }),
  }),

  delete: (
    threadId: ThreadId,
    options: { readonly onlyIfUnused?: boolean } = {},
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: options.onlyIfUnused === true ? "thread.delete (onlyIfUnused)" : "thread.delete",
    threadId,
    build: (ctx) =>
      Effect.succeed({
        type: "thread.delete",
        commandId: ctx.nextCommandId("delete"),
        threadId,
        ...(options.onlyIfUnused === undefined ? {} : { onlyIfUnused: options.onlyIfUnused }),
      }),
  }),

  fork: (
    sourceThreadId: ThreadId,
    targetThreadId: ThreadId,
    options: {
      readonly title?: string;
      readonly sideChat?: boolean;
      readonly sourceRunId?: RunId;
    } = {},
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `${options.sideChat === true ? "sideChat" : "thread.fork"} (${sourceThreadId} → ${targetThreadId})`,
    threadId: targetThreadId,
    build: (ctx) =>
      Effect.succeed({
        type: "thread.fork",
        commandId: ctx.nextCommandId("fork"),
        sourceThreadId,
        targetThreadId,
        sourcePoint:
          options.sourceRunId === undefined
            ? { type: "latest_stable" }
            : { type: "run", threadId: sourceThreadId, runId: options.sourceRunId },
        ...(options.title === undefined ? {} : { title: options.title }),
        ...(options.sideChat === undefined ? {} : { sideChat: options.sideChat }),
        createdBy: "user",
        creationSource: "web",
      }),
  }),

  mergeBack: (
    sourceThreadId: ThreadId,
    targetThreadId: ThreadId,
    options: { readonly sourceRunId?: RunId } = {},
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `thread.merge_back (${sourceThreadId} → ${targetThreadId})`,
    threadId: targetThreadId,
    build: (ctx) =>
      Effect.succeed({
        type: "thread.merge_back",
        commandId: ctx.nextCommandId("merge-back"),
        sourceThreadId,
        targetThreadId,
        sourcePoint:
          options.sourceRunId === undefined
            ? { type: "latest_stable" }
            : { type: "run", threadId: sourceThreadId, runId: options.sourceRunId },
        createdBy: "user",
        creationSource: "web",
      }),
  }),

  editQueued: (
    threadId: ThreadId,
    indexOrRunId: number | RunId,
    text: string,
    options: { readonly modelSelection?: ModelSelection } = {},
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `queued-run.edit (${String(indexOrRunId)})`,
    threadId,
    build: Effect.fn("Story.Thread.editQueued")(function* (ctx) {
      const runId =
        typeof indexOrRunId === "number"
          ? (yield* ctx.orchestrator
              .getThreadProjection(threadId)
              .pipe(
                Effect.mapError((cause) => new StepFailed({ step: 0, message: String(cause) })),
              )).runs.filter((r) => r.status === "queued")[indexOrRunId]?.id
          : indexOrRunId;
      if (runId === undefined) {
        return yield* new StepFailed({
          step: 0,
          message: `Thread.editQueued: no queued run at index ${String(indexOrRunId)}`,
        });
      }
      return {
        type: "queued-run.edit" as const,
        commandId: ctx.nextCommandId("edit-queued"),
        threadId: ctx.resolveThreadId(threadId),
        runId,
        text,
        ...(options.modelSelection === undefined ? {} : { modelSelection: options.modelSelection }),
      };
    }),
  }),

  rollback: (
    threadId: ThreadId,
    targetOrdinal: number,
    options: { readonly restoreFiles?: boolean } = {},
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `checkpoint.rollback (ordinal ${targetOrdinal})`,
    threadId,
    build: Effect.fn("Story.Thread.rollback")(function* (ctx) {
      const tid = ctx.resolveThreadId(threadId);
      const projection = yield* ctx.orchestrator
        .getThreadProjection(tid)
        .pipe(Effect.mapError((cause) => new StepFailed({ step: 0, message: String(cause) })));
      const checkpoint = projection.checkpoints.find((c) => c.ordinalWithinScope === targetOrdinal);
      if (checkpoint === undefined) {
        return yield* new StepFailed({
          step: 0,
          message: `Thread.rollback: no checkpoint at ordinal ${targetOrdinal} on ${tid} (available: [${projection.checkpoints.map((c) => c.ordinalWithinScope).join(", ")}])`,
        });
      }
      return {
        type: "checkpoint.rollback" as const,
        commandId: ctx.nextCommandId("rollback"),
        threadId: tid,
        scopeId: checkpoint.scopeId,
        checkpointId: checkpoint.id,
        ...(options.restoreFiles === undefined ? {} : { restoreFiles: options.restoreFiles }),
      };
    }),
  }),
};

const resolveActiveTurn = (ctx: StoryContext, threadId: ThreadId) =>
  Effect.suspend(() => {
    const tid = ctx.resolveThreadId(threadId);
    const turn = ctx.latestTurnFor(tid);
    if (turn === undefined) {
      return Effect.fail(
        new StepFailed({
          step: 0,
          message: `Provider event on ${tid}: no turn has started on this thread yet`,
        }),
      );
    }
    return Effect.succeed(turn);
  });

/**
 * External provider boundary: operation tokens for `Story.call`/`Story.succeed`/`Story.fail`,
 * typed error helpers, and provider event builders for `Story.emit`.
 */
export const Provider = {
  ...makeProviderOps(),
  for: (instanceId: string): ProviderOpMap => makeProviderOps(ProviderInstanceId.make(instanceId)),

  steerError:
    (cause: string): ProviderErrorBuilder =>
    (call) =>
      new ProviderAdapter.ProviderAdapterSteerRunError({
        driver: call.driver,
        providerThreadId: call.args.providerThreadId as ProviderThreadId,
        providerTurnId: call.args.providerTurnId as ProviderTurnId,
        cause,
      }),

  steerDeclined: (): ProviderErrorBuilder => (call) =>
    new ProviderAdapter.ProviderAdapterSteerDeclinedError({
      driver: call.driver,
      providerThreadId: call.args.providerThreadId as ProviderThreadId,
      providerTurnId: call.args.providerTurnId as ProviderTurnId,
    }),

  startError:
    (
      cause: string,
      options: { readonly refusedBeforePrompt?: boolean } = {},
    ): ProviderErrorBuilder =>
    (call) =>
      new ProviderAdapter.ProviderAdapterTurnStartError({
        driver: call.driver,
        threadId: call.args.threadId as ThreadId,
        providerThreadId: call.args.providerThreadId as ProviderThreadId,
        runId: call.args.runId as RunId,
        cause,
        ...(options.refusedBeforePrompt === undefined
          ? {}
          : { refusedBeforePrompt: options.refusedBeforePrompt }),
      }),

  interruptError:
    (cause: string): ProviderErrorBuilder =>
    (call) =>
      new ProviderAdapter.ProviderAdapterInterruptError({
        driver: call.driver,
        providerThreadId: call.args.providerThreadId as ProviderThreadId,
        providerTurnId: call.args.providerTurnId as ProviderTurnId,
        cause,
      }),

  interruptTimeout:
    (timeoutMs = 2_000): ProviderErrorBuilder =>
    (call) =>
      new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
        driver: call.driver,
        providerThreadId: call.args.providerThreadId as ProviderThreadId,
        providerTurnId: call.args.providerTurnId as ProviderTurnId,
        timeoutMs,
      }),

  forkError:
    (cause: string): ProviderErrorBuilder =>
    (call) =>
      new ProviderAdapter.ProviderAdapterForkThreadError({
        driver: call.driver,
        providerThreadId: call.args.sourceProviderThreadId as ProviderThreadId,
        cause,
      }),

  turnRunning: (threadId: ThreadId): ProviderEventBuilder => ({
    _tag: "ProviderEventBuilder",
    label: "turn running",
    threadId,
    build: Effect.fn("Story.Provider.turnRunning")(function* (ctx) {
      const turn = yield* resolveActiveTurn(ctx, threadId);
      return {
        events: [
          {
            type: "provider_turn.updated",
            driver: turn.driver,
            providerTurn: {
              id: turn.providerTurnId,
              providerThreadId: turn.providerThreadId,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: {
                driver: turn.driver,
                nativeId: `native:${turn.attemptId}`,
                strength: "strong",
              },
              ordinal: turn.ordinal,
              status: "running",
              startedAt: turn.startedAt,
              completedAt: null,
            },
          },
        ],
        awaitEvent: (event) =>
          event.type === "provider-turn.updated" &&
          event.threadId === turn.threadId &&
          event.payload.id === turn.providerTurnId &&
          event.payload.status === "running",
      };
    }),
  }),

  assistantMessage: (threadId: ThreadId, text: string): ProviderEventBuilder => ({
    _tag: "ProviderEventBuilder",
    label: `assistant ${JSON.stringify(clip(text, 28))}`,
    threadId,
    build: Effect.fn("Story.Provider.assistantMessage")(function* (ctx) {
      const turn = yield* resolveActiveTurn(ctx, threadId);
      const current = yield* ctx.orchestrator
        .getThreadProjection(turn.threadId)
        .pipe(Effect.mapError((cause) => new StepFailed({ step: 0, message: String(cause) })));
      const now = yield* DateTime.now;
      const messageId = ctx.nextMessageId("assistant");
      const itemId = TurnItemId.make(`item:${messageId}`);
      const ordinal =
        turn.runOrdinal * 100 +
        current.turnItems.filter((item) => item.runId === turn.runId).length +
        1;
      return {
        events: [
          {
            type: "message.updated",
            driver: turn.driver,
            message: {
              id: messageId,
              threadId: turn.threadId,
              runId: turn.runId,
              nodeId: turn.rootNodeId,
              role: "assistant",
              text,
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            type: "turn_item.updated",
            driver: turn.driver,
            turnItem: {
              id: itemId,
              threadId: turn.threadId,
              runId: turn.runId,
              nodeId: turn.rootNodeId,
              providerThreadId: turn.providerThreadId,
              providerTurnId: turn.providerTurnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              type: "assistant_message",
              status: "completed",
              title: null,
              messageId,
              text,
              streaming: false,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
        awaitEvent: (event) =>
          event.type === "turn-item.updated" &&
          event.threadId === turn.threadId &&
          event.payload.id === itemId,
      };
    }),
  }),

  turnCompleted: (
    threadId: ThreadId,
    options: { readonly threadDisposition?: "reusable" | "broken" } = {},
  ): ProviderEventBuilder => ({
    _tag: "ProviderEventBuilder",
    label: "turn completed",
    threadId,
    build: Effect.fn("Story.Provider.turnCompleted")(function* (ctx) {
      const turn = yield* resolveActiveTurn(ctx, threadId);
      const now = yield* DateTime.now;
      return {
        events: [
          {
            type: "provider_turn.updated",
            driver: turn.driver,
            providerTurn: {
              id: turn.providerTurnId,
              providerThreadId: turn.providerThreadId,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: {
                driver: turn.driver,
                nativeId: `native:${turn.attemptId}`,
                strength: "strong",
              },
              ordinal: turn.ordinal,
              status: "completed",
              startedAt: turn.startedAt,
              completedAt: now,
            },
          },
          {
            type: "turn.terminal",
            driver: turn.driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.providerTurnId,
            runOrdinal: turn.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: options.threadDisposition ?? "reusable",
          },
        ],
        awaitEvent: (event) =>
          event.type === "run.updated" &&
          event.threadId === turn.threadId &&
          event.payload.id === turn.runId &&
          event.payload.status === "completed",
        settlesInterrupt: true,
      };
    }),
  }),

  turnInterrupted: (
    threadId: ThreadId,
    options: { readonly reason?: string; readonly promptDropped?: true } = {},
  ): ProviderEventBuilder => ({
    _tag: "ProviderEventBuilder",
    label: "turn interrupted",
    threadId,
    build: Effect.fn("Story.Provider.turnInterrupted")(function* (ctx) {
      const turn = yield* resolveActiveTurn(ctx, threadId);
      const current = yield* ctx.orchestrator
        .getThreadProjection(turn.threadId)
        .pipe(Effect.mapError((cause) => new StepFailed({ step: 0, message: String(cause) })));
      const run = current.runs.find((r) => r.id === turn.runId);
      const awaitRunUpdated = run?.status === "running" && run.activeAttemptId === turn.attemptId;
      const now = yield* DateTime.now;
      return {
        events: [
          {
            type: "provider_turn.updated",
            driver: turn.driver,
            providerTurn: {
              id: turn.providerTurnId,
              providerThreadId: turn.providerThreadId,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: {
                driver: turn.driver,
                nativeId: `native:${turn.attemptId}`,
                strength: "strong",
              },
              ordinal: turn.ordinal,
              status: "interrupted",
              startedAt: turn.startedAt,
              completedAt: now,
            },
          },
          {
            type: "turn.terminal",
            driver: turn.driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.providerTurnId,
            runOrdinal: turn.runOrdinal,
            status: "interrupted",
            failure: null,
            ...(options.reason === undefined ? {} : { reason: options.reason }),
            ...(options.promptDropped === undefined
              ? {}
              : { promptDropped: options.promptDropped }),
            threadDisposition: "reusable",
          },
        ],
        awaitEvent: (event) =>
          awaitRunUpdated
            ? event.type === "run.updated" &&
              event.threadId === turn.threadId &&
              event.payload.id === turn.runId &&
              event.payload.status === "interrupted"
            : event.type === "provider-turn.updated" &&
              event.threadId === turn.threadId &&
              event.payload.id === turn.providerTurnId &&
              event.payload.status === "interrupted",
        settlesInterrupt: true,
      };
    }),
  }),

  turnFailed: (
    threadId: ThreadId,
    message: string,
    options: { readonly threadDisposition?: "reusable" | "broken" } = {},
  ): ProviderEventBuilder => ({
    _tag: "ProviderEventBuilder",
    label: `turn failed (${clip(message, 28)})`,
    threadId,
    build: Effect.fn("Story.Provider.turnFailed")(function* (ctx) {
      const turn = yield* resolveActiveTurn(ctx, threadId);
      const now = yield* DateTime.now;
      return {
        events: [
          {
            type: "provider_turn.updated",
            driver: turn.driver,
            providerTurn: {
              id: turn.providerTurnId,
              providerThreadId: turn.providerThreadId,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: {
                driver: turn.driver,
                nativeId: `native:${turn.attemptId}`,
                strength: "strong",
              },
              ordinal: turn.ordinal,
              status: "failed",
              startedAt: turn.startedAt,
              completedAt: now,
            },
          },
          {
            type: "turn.terminal",
            driver: turn.driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.providerTurnId,
            runOrdinal: turn.runOrdinal,
            failureItemOrdinal: 99,
            status: "failed",
            failure: makeProviderFailure({
              code: "provider_error",
              message,
            }),
            threadDisposition: options.threadDisposition ?? "reusable",
          },
        ],
        awaitEvent: (event) =>
          event.type === "run.updated" &&
          event.threadId === turn.threadId &&
          event.payload.id === turn.runId &&
          event.payload.status === "failed",
        settlesInterrupt: true,
      };
    }),
  }),

  approvalRequest: (
    threadId: ThreadId,
    input: { readonly id: string; readonly kind?: ProviderRequestKind },
  ): ProviderEventBuilder => ({
    _tag: "ProviderEventBuilder",
    label: `approval (${input.id})`,
    threadId,
    build: Effect.fn("Story.Provider.approvalRequest")(function* (ctx) {
      const turn = yield* resolveActiveTurn(ctx, threadId);
      const now = yield* DateTime.now;
      const requestId = RuntimeRequestId.make(input.id);
      const request: OrchestrationV2RuntimeRequest = {
        id: requestId,
        nodeId: turn.rootNodeId,
        providerTurnId: turn.providerTurnId,
        nativeRequestRef: {
          driver: turn.driver,
          nativeId: `native-req:${input.id}`,
          strength: "strong",
        },
        kind: input.kind ?? "command",
        status: "pending",
        responseCapability: {
          type: "live",
          providerSessionId: turn.providerSessionId,
        },
        createdAt: now,
        resolvedAt: null,
      };
      return {
        events: [
          {
            type: "runtime_request.updated",
            driver: turn.driver,
            threadId,
            runtimeRequest: request,
          },
        ],
        awaitEvent: (event) =>
          event.type === "runtime-request.updated" &&
          event.threadId === threadId &&
          event.payload.id === requestId,
      };
    }),
  }),

  userInputRequest: (
    threadId: ThreadId,
    input: { readonly id: string; readonly responseMode?: "live" | "message" },
  ): ProviderEventBuilder => ({
    _tag: "ProviderEventBuilder",
    label: `question (${input.id})`,
    threadId,
    build: Effect.fn("Story.Provider.userInputRequest")(function* (ctx) {
      const turn = yield* resolveActiveTurn(ctx, threadId);
      const now = yield* DateTime.now;
      const requestId = RuntimeRequestId.make(input.id);
      const isMessage = input.responseMode === "message";
      const request: OrchestrationV2RuntimeRequest = {
        id: requestId,
        nodeId: turn.rootNodeId,
        providerTurnId: turn.providerTurnId,
        nativeRequestRef: {
          driver: turn.driver,
          nativeId: `native-req:${input.id}`,
          strength: "strong",
        },
        kind: "user_input",
        status: "pending",
        responseCapability: isMessage
          ? { type: "message" }
          : {
              type: "live",
              providerSessionId: turn.providerSessionId,
            },
        createdAt: now,
        resolvedAt: null,
      };
      const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [
        {
          type: "runtime_request.updated",
          driver: turn.driver,
          threadId: turn.threadId,
          runtimeRequest: request,
        },
      ];
      if (isMessage) {
        events.push({
          type: "turn_item.updated",
          driver: turn.driver,
          turnItem: {
            id: TurnItemId.make(`item:${input.id}`),
            threadId: turn.threadId,
            runId: turn.runId,
            nodeId: turn.rootNodeId,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: turn.runOrdinal * 100 + 50,
            type: "user_input_request",
            status: "waiting",
            title: null,
            requestId,
            questions: [],
            responseMode: "message",
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          },
        });
      }
      return {
        events,
        awaitEvent: (event) =>
          isMessage
            ? event.type === "turn-item.updated" &&
              event.threadId === turn.threadId &&
              event.payload.id === TurnItemId.make(`item:${input.id}`)
            : event.type === "runtime-request.updated" &&
              event.threadId === turn.threadId &&
              event.payload.id === requestId,
      };
    }),
  }),

  plan: (
    threadId: ThreadId,
    input:
      | {
          readonly id: string;
          readonly kind: "proposed_plan";
          readonly markdown: string;
          readonly status?: "draft" | "active" | "completed" | "superseded";
        }
      | {
          readonly id: string;
          readonly kind: "todo_list";
          readonly steps: ReadonlyArray<{
            readonly id: string;
            readonly text: string;
            readonly status: "pending" | "running" | "completed";
          }>;
          readonly status?: "draft" | "active" | "completed" | "superseded";
        },
  ): ProviderEventBuilder => ({
    _tag: "ProviderEventBuilder",
    label: `plan ${input.id} (${input.kind})`,
    threadId,
    build: Effect.fn("Story.Provider.plan")(function* (ctx) {
      const turn = yield* resolveActiveTurn(ctx, threadId);
      const planId = PlanId.make(input.id);
      const status = input.status ?? "active";
      return {
        events: [
          {
            type: "plan.updated",
            driver: turn.driver,
            plan:
              input.kind === "proposed_plan"
                ? {
                    id: planId,
                    threadId: turn.threadId,
                    runId: turn.runId,
                    nodeId: turn.rootNodeId,
                    status,
                    kind: "proposed_plan",
                    markdown: input.markdown,
                  }
                : {
                    id: planId,
                    threadId: turn.threadId,
                    runId: turn.runId,
                    nodeId: turn.rootNodeId,
                    status,
                    kind: "todo_list",
                    steps: [...input.steps],
                  },
          },
        ],
        awaitEvent: (event) =>
          event.type === "plan.updated" &&
          event.threadId === turn.threadId &&
          event.payload.id === planId,
      };
    }),
  }),

  contextUsage: (
    threadId: ThreadId,
    usage: { readonly usedTokens: number; readonly maxTokens: number },
  ): ProviderEventBuilder => ({
    _tag: "ProviderEventBuilder",
    label: `contextUsage (${usage.usedTokens}/${usage.maxTokens})`,
    threadId,
    build: Effect.fn("Story.Provider.contextUsage")(function* (ctx) {
      const turn = yield* resolveActiveTurn(ctx, threadId);
      const current = yield* ctx.orchestrator
        .getThreadProjection(turn.threadId)
        .pipe(Effect.mapError((cause) => new StepFailed({ step: 0, message: String(cause) })));
      const providerThread = current.providerThreads.find((pt) => pt.id === turn.providerThreadId);
      if (providerThread === undefined) {
        return yield* new StepFailed({
          step: 0,
          message: `Provider.contextUsage: no providerThread ${turn.providerThreadId}`,
        });
      }
      const now = yield* DateTime.now;
      return {
        events: [
          {
            type: "provider_thread.updated",
            driver: turn.driver,
            providerThread: {
              ...providerThread,
              contextUsage: {
                usedTokens: usage.usedTokens,
                maxTokens: usage.maxTokens,
                updatedAt: now,
              },
              updatedAt: now,
            },
          },
        ],
        awaitEvent: (event) =>
          event.type === "provider-thread.updated" &&
          event.threadId === turn.threadId &&
          event.payload.id === turn.providerThreadId &&
          event.payload.contextUsage?.usedTokens === usage.usedTokens,
      };
    }),
  }),

  commandItem: (
    threadId: ThreadId,
    input: {
      readonly id: string;
      readonly command: string;
      readonly status?: "running" | "completed" | "failed" | "interrupted";
      readonly ordinal?: number;
    },
  ): ProviderEventBuilder => ({
    _tag: "ProviderEventBuilder",
    label: `command ${input.id} (${input.status ?? "running"})`,
    threadId,
    build: Effect.fn("Story.Provider.commandItem")(function* (ctx) {
      const turn = yield* resolveActiveTurn(ctx, threadId);
      const now = yield* DateTime.now;
      const itemId = TurnItemId.make(input.id);
      const status = input.status ?? "running";
      return {
        events: [
          {
            type: "turn_item.updated",
            driver: turn.driver,
            turnItem: {
              id: itemId,
              threadId,
              runId: turn.runId,
              nodeId: turn.rootNodeId,
              providerThreadId: turn.providerThreadId,
              providerTurnId: turn.providerTurnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: input.ordinal ?? 1,
              type: "command_execution",
              status,
              title: null,
              input: input.command,
              startedAt: now,
              completedAt: status === "running" ? null : now,
              updatedAt: now,
            },
          },
        ],
        awaitEvent: (event) =>
          event.type === "turn-item.updated" &&
          event.threadId === threadId &&
          event.payload.id === itemId &&
          event.payload.status === status,
      };
    }),
  }),

  backgroundWork: (threadId: ThreadId, pending: boolean): ProviderEventBuilder => ({
    _tag: "ProviderEventBuilder",
    label: `backgroundWork (${pending ? "pending" : "clear"})`,
    threadId,
    build: Effect.fn("Story.Provider.backgroundWork")(function* (ctx) {
      const turn = yield* resolveActiveTurn(ctx, threadId);
      return {
        events: [
          {
            type: "background_work.updated",
            driver: turn.driver,
            providerTurnId: turn.providerTurnId,
            pending,
          },
        ],
      };
    }),
  }),

  steerUpdated: (
    threadId: ThreadId,
    input: {
      readonly messageId: MessageId;
      readonly status: "pending" | "completed" | "cancelled";
      readonly atPromptStart?: true;
    },
  ): ProviderEventBuilder => ({
    _tag: "ProviderEventBuilder",
    label: `steer ${input.status}`,
    threadId,
    build: Effect.fn("Story.Provider.steerUpdated")(function* (ctx) {
      const turn = yield* resolveActiveTurn(ctx, threadId);
      return {
        events: [
          {
            type: "steer.updated",
            driver: turn.driver,
            threadId,
            runId: turn.runId,
            messageId: input.messageId,
            status: input.status,
            ...(input.atPromptStart === undefined ? {} : { atPromptStart: input.atPromptStart }),
          },
        ],
      };
    }),
  }),
};

const given = (...steps: ReadonlyArray<Step>): Step => ({ _tag: "Given", steps });

const givenEvents = (
  threadId: ThreadId,
  label: string,
  build: (
    ctx: StoryContext,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2DomainEvent>, StepFailed>,
): Step => ({ _tag: "GivenEvents", threadId, label, build });

const when = (command: OrchestrationV2Command | CommandBuilder): Step => ({
  _tag: "When",
  command,
});

const rejected = (
  expected: string | Record<string, unknown> | ((error: unknown) => void),
): Step => ({ _tag: "Rejected", expected });

const events = (threadId: ThreadId, ...matchers: ReadonlyArray<EventMatcher>): Step => ({
  _tag: "Events",
  threadId,
  matchers,
  exact: false,
});

const eventsExact = (threadId: ThreadId, ...matchers: ReadonlyArray<EventMatcher>): Step => ({
  _tag: "Events",
  threadId,
  matchers,
  exact: true,
});

type PartialMatcher<Args> = {
  readonly [K in keyof Args]?: Args[K] extends string ? Args[K] | RegExp : Args[K];
};

const callStep: {
  <Args>(op: ProviderOp<ProviderOpName, Args>, args?: PartialMatcher<Args>): Step;
  <Args>(tag: string, op: ProviderOp<ProviderOpName, Args>, args?: PartialMatcher<Args>): Step;
} = (...a: ReadonlyArray<unknown>): Step =>
  typeof a[0] === "string"
    ? {
        _tag: "Call",
        tag: a[0],
        op: a[1] as ProviderOp,
        args: a[2] as Record<string, unknown> | undefined,
      }
    : {
        _tag: "Call",
        tag: undefined,
        op: a[0] as ProviderOp,
        args: a[1] as Record<string, unknown> | undefined,
      };

const succeed: {
  <Success>(op: ProviderOp<ProviderOpName, unknown, Success>, value?: Success): Step;
  <Success>(tag: string, op: ProviderOp<ProviderOpName, unknown, Success>, value?: Success): Step;
} = (...a: ReadonlyArray<unknown>): Step =>
  typeof a[0] === "string"
    ? { _tag: "Answer", tag: a[0], op: a[1] as ProviderOp, mode: "succeed", value: a[2] }
    : { _tag: "Answer", tag: undefined, op: a[0] as ProviderOp, mode: "succeed", value: a[1] };

const failStep: {
  (op: ProviderOp, error: ProviderErrorBuilder): Step;
  (tag: string, op: ProviderOp, error: ProviderErrorBuilder): Step;
} = (...a: ReadonlyArray<unknown>): Step =>
  typeof a[0] === "string"
    ? { _tag: "Answer", tag: a[0], op: a[1] as ProviderOp, mode: "fail", value: a[2] }
    : { _tag: "Answer", tag: undefined, op: a[0] as ProviderOp, mode: "fail", value: a[1] };

const dieStep: {
  (op: ProviderOp, defect: unknown): Step;
  (tag: string, op: ProviderOp, defect: unknown): Step;
} = (...a: ReadonlyArray<unknown>): Step =>
  typeof a[0] === "string"
    ? { _tag: "Answer", tag: a[0], op: a[1] as ProviderOp, mode: "die", value: a[2] }
    : { _tag: "Answer", tag: undefined, op: a[0] as ProviderOp, mode: "die", value: a[1] };

const emit = (event: ProviderEventBuilder): Step => ({ _tag: "Emit", event });

const projection = (
  threadId: ThreadId,
  expected: Record<string, unknown> | ((projection: OrchestrationV2ThreadProjection) => void),
): Step => ({ _tag: "Projection", threadId, expected });

const runs = (threadId: ThreadId, expected: ReadonlyArray<RunStatusSpec>): Step => ({
  _tag: "Runs",
  threadId,
  expected,
});

const advance = (by: Duration.Input): Step => ({ _tag: "Advance", by });

const reconcile = (
  trigger: "startup" | "shutdown" = "startup",
  options: { readonly abortInFlightCalls?: boolean } = {},
): Step => ({
  _tag: "Reconcile",
  trigger,
  ...(options.abortInFlightCalls === undefined
    ? {}
    : { abortInFlightCalls: options.abortInFlightCalls }),
});

const action = (
  label: string,
  run: (ctx: StoryContext) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>,
): Step => ({ _tag: "Action", label, run });

const runningTurn = (
  threadId: ThreadId,
  prompt: string,
  options: {
    readonly title?: string;
    readonly modelSelection?: ModelSelection;
    readonly messageId?: MessageId;
  } = {},
): Step =>
  given(
    when(
      Thread.create(threadId, {
        ...(options.title === undefined ? {} : { title: options.title }),
        ...(options.modelSelection === undefined ? {} : { modelSelection: options.modelSelection }),
      }),
    ),
    when(
      options.messageId === undefined
        ? Thread.send(threadId, prompt)
        : Thread.send(threadId, prompt, { messageId: options.messageId }),
    ),
    callStep(Provider.startTurn, { threadId, text: prompt }),
    succeed(Provider.startTurn),
    emit(Provider.turnRunning(threadId)),
  );

const make = (options: StoryOptions = {}) => {
  const storyName = options.name ?? "story";
  const providerEntries = Object.entries(
    options.providers ?? {
      codex: { driver: "codex", capabilities: CodexProviderCapabilitiesV2 },
    },
  );
  const firstEntry = providerEntries[0]!;
  const defaultModel: ModelSelection = options.defaultModel ?? {
    instanceId: ProviderInstanceId.make(firstEntry[0]),
    model: "test-model",
  };
  const defaultProjectId = ProjectId.make(`project:${storyName}`);

  return (...steps: ReadonlyArray<Step>): Effect.Effect<void, StoryFailure> =>
    Effect.scoped(
      Effect.gen(function* () {
        const calls: Array<PendingCall> = [];
        const activeWorkers = new Map<number, WorkerState>();
        const workerFailures: Array<string> = [];
        const latestTurnByThread = new Map<ThreadId, LatestTurnInfo>();
        const eventQueuesBySession = new Map<
          string,
          Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>
        >();
        const activeSessionKeyByThread = new Map<ThreadId, string>();
        let workerSeq = 0;
        let commandSeq = 0;
        let messageSeq = 0;
        let eventSeq = 0;
        let stateSignal = Deferred.makeUnsafe<void>();

        const notify = () => {
          Deferred.doneUnsafe(stateSignal, Exit.void);
          stateSignal = Deferred.makeUnsafe<void>();
        };

        const hasUnparkedWorker = () => {
          for (const worker of activeWorkers.values()) {
            if (!worker.parked && !worker.done) return true;
          }
          return false;
        };

        const waitUntilAllWorkersParkedOrDone = Effect.gen(function* () {
          while (hasUnparkedWorker()) {
            const currentSignal = stateSignal;
            yield* Deferred.await(currentSignal);
          }
        });

        const suspendCall = Effect.fn("Story.suspendCall")(function* <A>(
          instanceId: ProviderInstanceId,
          driver: ProviderDriverKind,
          op: ProviderOpName,
          args: Record<string, unknown>,
          threadId: ThreadId | undefined,
        ) {
          const worker = yield* CurrentStoryWorker;
          const deferred = yield* Deferred.make<unknown, ProviderAdapter.ProviderAdapterV2Error>();
          calls.push({
            instanceId,
            driver,
            op,
            args,
            deferred,
            worker,
            threadId,
            tag: undefined,
            expected: false,
          });
          if (worker !== undefined) {
            worker.parked = true;
          }
          notify();
          return (yield* Deferred.await(deferred)) as A;
        });

        const adapters: Array<ProviderAdapter.ProviderAdapterV2["Service"]> = providerEntries.map(
          ([key, config]) => {
            const instanceId = ProviderInstanceId.make(key);
            const driver = ProviderDriverKind.make(config.driver ?? key);
            const capabilities: OrchestrationV2ProviderCapabilities = {
              ...CodexProviderCapabilitiesV2,
              ...config.capabilities,
              sessions: {
                ...CodexProviderCapabilitiesV2.sessions,
                ...config.capabilities?.sessions,
              },
              threads: {
                ...CodexProviderCapabilitiesV2.threads,
                ...config.capabilities?.threads,
              },
              turns: {
                ...CodexProviderCapabilitiesV2.turns,
                ...config.capabilities?.turns,
              },
            };
            return {
              instanceId,
              driver,
              getCapabilities: () => Effect.succeed(capabilities),
              planSelectionTransition:
                config.planSelectionTransition ??
                (() => Effect.succeed({ type: "apply_on_next_turn" as const })),
              ...(config.needsOwnTurn === undefined ? {} : { needsOwnTurn: config.needsOwnTurn }),
              openSession: Effect.fn("Story.ProviderAdapter.openSession")(function* (input) {
                const now = yield* DateTime.now;
                const sessionEvents =
                  yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
                const sessionKey = `${instanceId}:${input.providerSessionId}`;
                eventQueuesBySession.set(sessionKey, sessionEvents);
                return {
                  instanceId,
                  driver,
                  providerSessionId: input.providerSessionId,
                  providerSession: {
                    id: input.providerSessionId,
                    driver,
                    providerInstanceId: instanceId,
                    status: "ready" as const,
                    cwd: input.runtimePolicy.cwd ?? "/story",
                    model: input.modelSelection.model,
                    capabilities,
                    createdAt: now,
                    updatedAt: now,
                    lastError: null,
                  },
                  events: Stream.fromQueue(sessionEvents),
                  ...(config.hasPendingBackgroundWorkForThread === undefined
                    ? {}
                    : {
                        hasPendingBackgroundWorkForThread: config.hasPendingBackgroundWorkForThread,
                      }),
                  ensureThread: ({ threadId }) => {
                    activeSessionKeyByThread.set(threadId, sessionKey);
                    return Effect.succeed({
                      id: ProviderThreadId.make(`provider-thread:${instanceId}:${threadId}`),
                      driver,
                      providerInstanceId: instanceId,
                      providerSessionId: input.providerSessionId,
                      appThreadId: threadId,
                      ownerNodeId: null,
                      nativeThreadRef: {
                        driver,
                        nativeId: `native:${instanceId}:${threadId}`,
                        strength: "strong" as const,
                      },
                      nativeConversationHeadRef: null,
                      status: "idle" as const,
                      firstRunOrdinal: null,
                      lastRunOrdinal: null,
                      handoffIds: [],
                      forkedFrom: null,
                      createdAt: now,
                      updatedAt: now,
                    });
                  },
                  resumeThread: ({ providerThread, threadId }) => {
                    const targetThreadId = threadId ?? providerThread.appThreadId;
                    if (targetThreadId !== null) {
                      activeSessionKeyByThread.set(targetThreadId, sessionKey);
                    }
                    return Effect.succeed(providerThread);
                  },
                  startTurn: Effect.fn("Story.ProviderAdapter.startTurn")(function* (turn) {
                    const turnNow = yield* DateTime.now;
                    const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
                    activeSessionKeyByThread.set(turn.threadId, sessionKey);
                    latestTurnByThread.set(turn.threadId, {
                      threadId: turn.threadId,
                      instanceId,
                      driver,
                      providerSessionId: input.providerSessionId,
                      providerThreadId: turn.providerThread.id,
                      providerTurnId,
                      runId: turn.runId,
                      attemptId: turn.attemptId,
                      rootNodeId: turn.rootNodeId,
                      ordinal: turn.providerTurnOrdinal,
                      runOrdinal: turn.runOrdinal,
                      startedAt: turnNow,
                      messageId: turn.message.messageId,
                    });
                    return yield* suspendCall<void>(
                      instanceId,
                      driver,
                      "startTurn",
                      {
                        instanceId,
                        threadId: turn.threadId,
                        runId: turn.runId,
                        messageId: turn.message.messageId,
                        text: turn.message.text,
                        model: turn.modelSelection.model,
                        providerThreadId: turn.providerThread.id,
                        raw: turn,
                      },
                      turn.threadId,
                    );
                  }),
                  steerTurn: (steer) =>
                    suspendCall<void>(
                      instanceId,
                      driver,
                      "steerTurn",
                      {
                        instanceId,
                        threadId: steer.providerThread.appThreadId ?? ThreadId.make("unknown"),
                        providerThreadId: steer.providerThread.id,
                        providerTurnId: steer.providerTurnId,
                        messageId: steer.message.messageId,
                        text: steer.message.text,
                        raw: steer,
                      },
                      steer.providerThread.appThreadId ?? undefined,
                    ),
                  interruptTurn: Effect.fn("Story.ProviderAdapter.interruptTurn")(
                    function* (interrupt) {
                      const threadId = interrupt.providerThread.appThreadId ?? undefined;
                      yield* suspendCall<void>(
                        instanceId,
                        driver,
                        "interruptTurn",
                        {
                          instanceId,
                          threadId: threadId ?? ThreadId.make("unknown"),
                          providerThreadId: interrupt.providerThread.id,
                          providerTurnId: interrupt.providerTurnId,
                          requestRuntimeRestart: interrupt.requestRuntimeRestart,
                          raw: interrupt,
                        },
                        threadId,
                      );
                      // After interruptTurn succeeds on a running turn, ProviderTurnControlService
                      // waits up to 2s on TestClock for native terminal confirmation. Park this
                      // worker until either Story.emit(turnInterrupted) or Story.advance("2s").
                      const worker = yield* CurrentStoryWorker;
                      if (worker !== undefined && threadId !== undefined) {
                        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
                        worker.parked = true;
                        worker.awaitingConfirmationThreadId = threadId;
                        worker.awaitingConfirmationUntilMs = nowMs + 2_000;
                        notify();
                      }
                    },
                  ),
                  respondToRuntimeRequest: (response) =>
                    suspendCall<void>(
                      instanceId,
                      driver,
                      "respondToRuntimeRequest",
                      {
                        instanceId,
                        requestId: response.requestId,
                        decision: response.decision,
                        feedback: response.feedback,
                        answers: response.answers,
                        raw: response,
                      },
                      undefined,
                    ),
                  applyModelSelection: (selInput) =>
                    suspendCall<void>(
                      instanceId,
                      driver,
                      "applyModelSelection",
                      {
                        instanceId,
                        providerThreadId: selInput.providerThread.id,
                        modelSelection: selInput.modelSelection,
                        model: selInput.modelSelection.model,
                      },
                      selInput.providerThread.appThreadId ?? undefined,
                    ),
                  applyThreadTitle: (titleInput) =>
                    suspendCall<void>(
                      instanceId,
                      driver,
                      "applyThreadTitle",
                      {
                        instanceId,
                        providerThreadId: titleInput.providerThread.id,
                        title: titleInput.title,
                      },
                      titleInput.providerThread.appThreadId ?? undefined,
                    ),
                  stopSubagent: (subInput) =>
                    suspendCall<void | ProviderAdapter.ProviderAdapterV2SubagentOutcome>(
                      instanceId,
                      driver,
                      "stopSubagent",
                      {
                        instanceId,
                        providerThreadId: subInput.providerThread.id,
                        nativeTaskId: subInput.nativeTaskId,
                      },
                      subInput.providerThread.appThreadId ?? undefined,
                    ),
                  unloadThread: (unloadInput) =>
                    suspendCall<void>(
                      instanceId,
                      driver,
                      "unloadThread",
                      {
                        instanceId,
                        providerThreadId: unloadInput.providerThread.id,
                        archive: unloadInput.archive,
                      },
                      unloadInput.providerThread.appThreadId ?? undefined,
                    ),
                  readThreadSnapshot: () => Effect.die("readThreadSnapshot is not stubbed"),
                  rollbackThread: Effect.fn("Story.ProviderAdapter.rollbackThread")(
                    function* (rbInput) {
                      const result = yield* suspendCall<
                        ProviderAdapter.ProviderAdapterV2ThreadSnapshot | undefined
                      >(
                        instanceId,
                        driver,
                        "rollbackThread",
                        {
                          instanceId,
                          threadId: rbInput.providerThread.appThreadId,
                          providerThreadId: rbInput.providerThread.id,
                          target: rbInput.target,
                          turnCount: rbInput.providerThreadTurns.length,
                        },
                        rbInput.providerThread.appThreadId ?? undefined,
                      );
                      if (result !== undefined) return result;
                      return {
                        providerThread: rbInput.providerThread,
                        messages: [],
                        runtimeRequests: [],
                      };
                    },
                  ),
                  forkThread: Effect.fn("Story.ProviderAdapter.forkThread")(function* (forkInput) {
                    const forkNow = yield* DateTime.now;
                    activeSessionKeyByThread.set(forkInput.targetThreadId, sessionKey);
                    const result = yield* suspendCall<OrchestrationV2ProviderThread | undefined>(
                      instanceId,
                      driver,
                      "forkThread",
                      {
                        instanceId,
                        sourceProviderThreadId: forkInput.sourceProviderThread.id,
                        targetThreadId: forkInput.targetThreadId,
                      },
                      forkInput.targetThreadId,
                    );
                    if (result !== undefined) return result;
                    return {
                      id: ProviderThreadId.make(
                        `provider-thread:${instanceId}:${forkInput.targetThreadId}`,
                      ),
                      driver,
                      providerInstanceId: instanceId,
                      providerSessionId: input.providerSessionId,
                      appThreadId: forkInput.targetThreadId,
                      ownerNodeId: null,
                      nativeThreadRef: {
                        driver,
                        nativeId: `native:fork:${instanceId}:${forkInput.targetThreadId}`,
                        strength: "strong" as const,
                      },
                      nativeConversationHeadRef: null,
                      status: "idle" as const,
                      firstRunOrdinal: null,
                      lastRunOrdinal: null,
                      handoffIds: [],
                      forkedFrom: {
                        providerThreadId: forkInput.sourceProviderThread.id,
                        nativeThreadRef: forkInput.sourceProviderThread.nativeThreadRef,
                        sourceTurnId: forkInput.providerTurnId ?? null,
                      },
                      createdAt: forkNow,
                      updatedAt: forkNow,
                    };
                  }),
                };
              }),
            };
          },
        );

        const layerDatabase = SqlitePersistence.layerMemory;
        const runtimeLayer = Layer.merge(
          layerDatabase,
          ProviderReplayHarness.layerWithRegistry(
            { name: storyName },
            ProviderAdapterRegistry.layerFromAdapters(adapters),
            {
              databaseLayer: layerDatabase,
              runEffectWorker: false,
              ...(options.runContinuationWorker === undefined
                ? {}
                : { runContinuationWorker: options.runContinuationWorker }),
              ...(options.continueThreadsAfterServerUpdate === undefined
                ? {}
                : {
                    continueThreadsAfterServerUpdate: options.continueThreadsAfterServerUpdate,
                  }),
              ...(options.managedPolicy === undefined
                ? {}
                : { managedPolicy: options.managedPolicy }),
              ...(options.threadGroupsEnabled === undefined
                ? {}
                : { threadGroupsEnabled: options.threadGroupsEnabled }),
            },
          ),
        );

        const runtimeContext = yield* Layer.build(runtimeLayer).pipe(Effect.orDie);
        const orchestrator = Context.get(runtimeContext, Orchestrator.OrchestratorV2);
        const eventSink = Context.get(runtimeContext, EventSink.EventSinkV2);
        const worker = Context.get(runtimeContext, EffectWorker.OrchestrationEffectWorkerV2);
        const sessions = Context.get(
          runtimeContext,
          ProviderSessionManager.ProviderSessionManagerV2,
        );
        const recovery = Context.get(
          runtimeContext,
          ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService,
        );
        const sql = Context.get(runtimeContext, SqlClient.SqlClient);
        const threadAliases = new Map<ThreadId, ThreadId>();
        const resolveThreadId = (id: ThreadId) => threadAliases.get(id) ?? id;
        const resolveCallArgs = (args: Record<string, unknown> | undefined) => {
          if (args === undefined) return undefined;
          const out: Record<string, unknown> = { ...args };
          if (typeof out.threadId === "string") {
            out.threadId = resolveThreadId(out.threadId as ThreadId);
          }
          if (typeof out.targetThreadId === "string") {
            out.targetThreadId = resolveThreadId(out.targetThreadId as ThreadId);
          }
          return out;
        };

        const eventsByThread = new Map<ThreadId, Array<OrchestrationV2DomainEvent>>();
        const cursors = new Map<ThreadId, number>();
        const touchedThreads = new Set<ThreadId>();
        yield* orchestrator.streamDomainEvents.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              touchedThreads.add(event.threadId);
              let list = eventsByThread.get(event.threadId);
              if (list === undefined) {
                list = [];
                eventsByThread.set(event.threadId, list);
              }
              list.push(event);
            }),
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        const storyContext: StoryContext = {
          orchestrator,
          eventSink,
          worker,
          sessions,
          recovery,
          sql,
          defaultModel,
          defaultProjectId,
          nextCommandId: (prefix = "cmd") =>
            CommandId.make(`${storyName}:${prefix}:${++commandSeq}`),
          nextMessageId: (prefix = "msg") =>
            MessageId.make(`${storyName}:${prefix}:${++messageSeq}`),
          nextEventId: (prefix = "evt") => EventId.make(`${storyName}:${prefix}:${++eventSeq}`),
          resolveThreadId,
          bindThreadAlias: (alias, actual) => {
            threadAliases.set(alias, actual);
          },
          latestTurnFor: (threadId) => latestTurnByThread.get(resolveThreadId(threadId)),
        };

        const settle = Effect.fn("Story.settle")(function* (stepNumber: number) {
          for (let iteration = 0; iteration < 1_000; iteration += 1) {
            if (workerFailures.length > 0) {
              return yield* new StepFailed({
                step: stepNumber,
                message: `an outbox worker fiber failed: ${workerFailures[0]}`,
              });
            }
            const nextAt = yield* worker.nextClaimableAt().pipe(Effect.orDie);
            const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
            const hasClaimable =
              Option.isSome(nextAt) && DateTime.toEpochMillis(nextAt.value) <= nowMs;
            if (hasClaimable) {
              const state: WorkerState = {
                id: ++workerSeq,
                fiber: undefined,
                parked: false,
                awaitingConfirmationThreadId: undefined,
                awaitingConfirmationUntilMs: undefined,
                done: false,
              };
              activeWorkers.set(state.id, state);
              state.fiber = yield* worker.runOnce().pipe(
                Effect.provideService(CurrentStoryWorker, state),
                Effect.catchCause((cause) =>
                  Effect.sync(() => {
                    if (!Cause.hasInterruptsOnly(cause)) {
                      workerFailures.push(String(Cause.squash(cause)));
                    }
                  }),
                ),
                Effect.ensuring(
                  Effect.sync(() => {
                    state.done = true;
                    activeWorkers.delete(state.id);
                    notify();
                  }),
                ),
                Effect.forkScoped,
              );
              yield* waitUntilAllWorkersParkedOrDone;
              continue;
            }
            if (hasUnparkedWorker()) {
              yield* waitUntilAllWorkersParkedOrDone;
              continue;
            }
            const beforeSeq = yield* eventSink.latestSequence().pipe(Effect.orDie);
            let woke = false;
            for (let quiet = 0; quiet < 16; quiet += 1) {
              yield* Effect.yieldNow;
              const recheck = yield* worker.nextClaimableAt().pipe(Effect.orDie);
              const recheckNowMs = DateTime.toEpochMillis(yield* DateTime.now);
              const afterSeq = yield* eventSink.latestSequence().pipe(Effect.orDie);
              if (
                (Option.isSome(recheck) && DateTime.toEpochMillis(recheck.value) <= recheckNowMs) ||
                hasUnparkedWorker() ||
                afterSeq !== beforeSeq
              ) {
                woke = true;
                break;
              }
            }
            if (woke) continue;
            if (workerFailures.length > 0) {
              return yield* new StepFailed({
                step: stepNumber,
                message: `an outbox worker fiber failed: ${workerFailures[0]}`,
              });
            }
            return;
          }
          return yield* new StepFailed({
            step: stepNumber,
            message: "the story did not settle (an outbox effect is looping?)",
          });
        });

        let lastOutcome:
          | { readonly _tag: "Accepted" }
          | { readonly _tag: "Rejected"; readonly error: unknown }
          | undefined;
        let unassertedRejection: { readonly step: number; readonly error: unknown } | undefined;

        const rejectionNotAsserted = (rejectedInfo: NonNullable<typeof unassertedRejection>) =>
          new StepFailed({
            step: rejectedInfo.step,
            message: `the command was rejected with ${String(rejectedInfo.error)}, which no step asserts`,
            detail: `rejected ${summarize(rejectedInfo.error)}`,
          });

        const matchOp = (call: PendingCall, op: ProviderOp) =>
          call.op === op.op && (op.instanceId === undefined || call.instanceId === op.instanceId);

        const runStep: (
          s: Step,
          stepNumber: number,
        ) => Effect.Effect<void, StepFailed, Scope.Scope> = Effect.fn("Story.runStep")(function* (
          s: Step,
          stepNumber: number,
        ) {
          const fail = (
            message: string,
            compared?: {
              readonly expected: string;
              readonly actual: string;
              readonly label?: string;
            },
          ) => new StepFailed({ step: stepNumber, message: `${s._tag}: ${message}`, ...compared });

          if (unassertedRejection !== undefined && s._tag !== "Rejected") {
            return yield* rejectionNotAsserted(unassertedRejection);
          }

          switch (s._tag) {
            case "Given": {
              for (const nested of s.steps) {
                yield* runStep(nested, stepNumber);
              }
              for (const [tid, list] of eventsByThread.entries()) {
                cursors.set(tid, list.length);
              }
              break;
            }
            case "GivenEvents": {
              touchedThreads.add(s.threadId);
              const built = yield* s
                .build(storyContext)
                .pipe(
                  Effect.mapError(
                    (err) => new StepFailed({ step: stepNumber, message: err.message }),
                  ),
                );
              yield* eventSink
                .write({ events: built })
                .pipe(Effect.mapError((cause) => fail(String(cause))));
              yield* settle(stepNumber);
              cursors.set(s.threadId, (eventsByThread.get(s.threadId) ?? []).length);
              break;
            }
            case "When": {
              const rawTid = commandThreadId(s.command);
              const tid = rawTid === undefined ? undefined : resolveThreadId(rawTid);
              if (tid !== undefined) touchedThreads.add(tid);
              const command = isCommandBuilder(s.command)
                ? yield* s.command
                    .build(storyContext)
                    .pipe(
                      Effect.mapError(
                        (err) => new StepFailed({ step: stepNumber, message: err.message }),
                      ),
                    )
                : s.command;
              const result = yield* orchestrator.dispatch(command).pipe(Effect.result);
              if (result._tag === "Success") {
                lastOutcome = { _tag: "Accepted" };
                if (isCommandBuilder(s.command) && s.command.onCommitted !== undefined) {
                  s.command.onCommitted(storyContext, result.success.storedEvents);
                }
              } else {
                lastOutcome = { _tag: "Rejected", error: result.failure };
                unassertedRejection = { step: stepNumber, error: result.failure };
              }
              yield* settle(stepNumber);
              break;
            }
            case "Rejected": {
              if (lastOutcome?._tag !== "Rejected") {
                return yield* fail(
                  `expected a rejection, the command was ${lastOutcome ? "accepted" : "never sent"}`,
                  {
                    expected:
                      typeof s.expected === "function" ? "rejection" : summarize(s.expected),
                    actual: lastOutcome ? "accepted" : "never sent",
                  },
                );
              }
              const err = lastOutcome.error;
              if (typeof s.expected === "function") {
                const check = s.expected;
                yield* Effect.try({
                  try: () => check(err),
                  catch: (e) => fail(String(e)),
                });
              } else if (typeof s.expected === "string") {
                const tag =
                  err !== null && typeof err === "object" && "_tag" in err
                    ? String((err as { readonly _tag: unknown })._tag)
                    : "";
                const causeText =
                  err !== null && typeof err === "object" && "cause" in err && err.cause != null
                    ? String(err.cause)
                    : "";
                const text = causeText.length > 0 ? `${String(err)} (${causeText})` : String(err);
                if (tag !== s.expected && !text.includes(s.expected)) {
                  return yield* fail(`expected ${s.expected}, got ${text}`, {
                    expected: s.expected,
                    actual: text,
                  });
                }
              } else if (!partial(s.expected, err)) {
                return yield* fail(`expected ${show(s.expected)}, got ${show(err)}`, {
                  expected: summarize(s.expected),
                  actual: summarize(err),
                });
              }
              unassertedRejection = undefined;
              break;
            }
            case "Events": {
              const tid = resolveThreadId(s.threadId);
              touchedThreads.add(tid);
              const committed = eventsByThread.get(tid) ?? [];
              const from = cursors.get(tid) ?? 0;
              const slice = committed.slice(from);
              if (s.matchers.length === 0) {
                if (slice.length > 0) {
                  return yield* fail(
                    `expected no new events on ${tid}, got [${slice.map((e) => e.type).join(", ")}]`,
                    {
                      label: tid,
                      expected: "nothing new",
                      actual: slice.map((e) => e.type).join(", "),
                    },
                  );
                }
                break;
              }
              if (s.exact) {
                const ok =
                  slice.length >= s.matchers.length &&
                  s.matchers.every((matcher, idx) => matchesEvent(matcher, slice[idx]!));
                if (!ok) {
                  return yield* fail(`exact events did not match on ${tid}`, {
                    label: tid,
                    expected: describeStep(s),
                    actual: slice.map((e) => e.type).join(", ") || "nothing",
                  });
                }
                cursors.set(tid, from + s.matchers.length);
                break;
              }
              let scan = 0;
              for (const matcher of s.matchers) {
                const found = slice.findIndex(
                  (event, idx) => idx >= scan && matchesEvent(matcher, event),
                );
                if (found === -1) {
                  return yield* fail(`expected event not found on ${tid}`, {
                    label: tid,
                    expected:
                      typeof matcher === "string"
                        ? matcher
                        : typeof matcher === "function"
                          ? "<predicate>"
                          : summarize(matcher),
                    actual:
                      slice
                        .slice(scan)
                        .map((e) => e.type)
                        .join(", ") || "nothing",
                  });
                }
                scan = found + 1;
              }
              cursors.set(tid, from + scan);
              break;
            }
            case "Call": {
              const expectedArgs = resolveCallArgs(s.args);
              const pending = calls.filter((c) => matchOp(c, s.op));
              const match = pending.find(
                (c) => !c.expected && (expectedArgs === undefined || partial(expectedArgs, c.args)),
              );
              if (match === undefined) {
                const expectedKeys =
                  expectedArgs === undefined ? undefined : Object.keys(expectedArgs);
                const projected = pending.map((c) =>
                  expectedKeys === undefined
                    ? c.args
                    : Object.fromEntries(expectedKeys.map((k) => [k, c.args[k]])),
                );
                return yield* fail(
                  `no unmatched pending call to ${describeOp(undefined, s.op)} matches ${expectedArgs === undefined ? "any args" : show(expectedArgs)}`,
                  {
                    label: describeOp(s.tag, s.op),
                    expected: expectedArgs === undefined ? "a call" : summarize(expectedArgs),
                    actual: pending.length === 0 ? "no pending calls" : summarize(projected),
                  },
                );
              }
              if (s.tag !== undefined) {
                if (calls.some((c) => c.tag === s.tag)) {
                  return yield* fail(`"${s.tag}" already names a pending call`);
                }
                match.tag = s.tag;
              }
              match.expected = true;
              break;
            }
            case "Answer": {
              const index =
                s.tag !== undefined
                  ? calls.findIndex((c) => c.tag === s.tag && matchOp(c, s.op))
                  : (() => {
                      const matching = calls
                        .map((c, idx) => ({ c, idx }))
                        .filter(({ c }) => matchOp(c, s.op));
                      if (matching.length > 1) return -2;
                      return matching[0]?.idx ?? -1;
                    })();
              if (index === -2) {
                return yield* fail(
                  `several calls to ${describeOp(undefined, s.op)} are pending; tag each with Story.call("tag", ...)`,
                );
              }
              if (index === -1) {
                return yield* fail(`no pending call to ${describeOp(s.tag, s.op)} to answer`);
              }
              const [call] = calls.splice(index, 1);
              if (!call!.expected) {
                return yield* fail(
                  `assert ${describeOp(s.tag, s.op)} with Story.call(...) before answering it`,
                );
              }
              if (call!.worker !== undefined) {
                call!.worker.parked = false;
              }
              const exit =
                s.mode === "succeed"
                  ? Exit.succeed(s.value)
                  : s.mode === "fail"
                    ? Exit.fail(
                        typeof s.value === "function"
                          ? (s.value as (c: PendingCall) => ProviderAdapter.ProviderAdapterV2Error)(
                              call!,
                            )
                          : (s.value as ProviderAdapter.ProviderAdapterV2Error),
                      )
                    : Exit.die(s.value);
              yield* Deferred.done(call!.deferred, exit);
              yield* settle(stepNumber);
              break;
            }
            case "Emit": {
              const tid = resolveThreadId(s.event.threadId);
              touchedThreads.add(tid);
              const built = yield* s.event
                .build(storyContext)
                .pipe(
                  Effect.mapError(
                    (err) => new StepFailed({ step: stepNumber, message: err.message }),
                  ),
                );
              const sessionKey = activeSessionKeyByThread.get(tid);
              const queue =
                sessionKey === undefined ? undefined : eventQueuesBySession.get(sessionKey);
              if (queue === undefined) {
                return yield* fail(`no live provider session queue for ${tid}`);
              }
              const waiter =
                built.awaitEvent === undefined
                  ? undefined
                  : yield* orchestrator.streamDomainEvents.pipe(
                      Stream.filter(built.awaitEvent),
                      Stream.take(1),
                      Stream.runDrain,
                      Effect.mapError((cause) => fail(String(cause))),
                      Effect.forkScoped,
                    );
              if (waiter !== undefined) {
                yield* Effect.yieldNow;
              }
              for (const event of built.events) {
                yield* Queue.offer(queue, event);
              }
              if (waiter !== undefined) {
                yield* Fiber.join(waiter);
              } else {
                yield* Effect.yieldNow;
              }
              if (built.settlesInterrupt === true) {
                for (const w of activeWorkers.values()) {
                  if (w.awaitingConfirmationThreadId === tid) {
                    w.parked = false;
                    w.awaitingConfirmationThreadId = undefined;
                    w.awaitingConfirmationUntilMs = undefined;
                  }
                }
              }
              yield* settle(stepNumber);
              break;
            }
            case "Projection": {
              const tid = resolveThreadId(s.threadId);
              touchedThreads.add(tid);
              const current = yield* orchestrator
                .getThreadProjection(tid)
                .pipe(Effect.mapError((cause) => fail(String(cause))));
              if (typeof s.expected === "function") {
                const check = s.expected;
                yield* Effect.try({
                  try: () => check(current),
                  catch: (e) => fail(String(e)),
                });
              } else if (!partial(s.expected, current)) {
                return yield* fail(
                  `${tid}\n  expected ${show(s.expected)}\n  actual   ${show(current)}`,
                  {
                    label: tid,
                    expected: summarize(s.expected),
                    actual: summarize(current),
                  },
                );
              }
              break;
            }
            case "Runs": {
              const tid = resolveThreadId(s.threadId);
              touchedThreads.add(tid);
              const current = yield* orchestrator
                .getThreadProjection(tid)
                .pipe(Effect.mapError((cause) => fail(String(cause))));
              const actual = current.runs.map(formatRunStatus);
              if (!arraysEqual(actual, s.expected)) {
                return yield* fail(`${tid} runs mismatch`, {
                  label: tid,
                  expected: `[${s.expected.join(", ")}]`,
                  actual: `[${actual.join(", ")}]`,
                });
              }
              break;
            }
            case "Advance": {
              yield* TestClock.adjust(s.by);
              const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
              for (const w of activeWorkers.values()) {
                if (
                  w.awaitingConfirmationUntilMs !== undefined &&
                  w.awaitingConfirmationUntilMs <= nowMs
                ) {
                  w.parked = false;
                  w.awaitingConfirmationThreadId = undefined;
                  w.awaitingConfirmationUntilMs = undefined;
                }
              }
              yield* settle(stepNumber);
              break;
            }
            case "Reconcile": {
              if (s.abortInFlightCalls === true) {
                calls.length = 0;
                const fibers = Array.from(activeWorkers.values(), (w) => w.fiber).filter(
                  (fiber): fiber is Fiber.Fiber<unknown, unknown> => fiber !== undefined,
                );
                for (const fiber of fibers) {
                  yield* Fiber.interrupt(fiber);
                }
                activeWorkers.clear();
              }
              yield* recovery
                .reconcile(s.trigger)
                .pipe(Effect.mapError((cause) => fail(String(cause))));
              if (s.trigger === "startup") {
                yield* orchestrator.recoverDelegatedTasks;
              }
              yield* settle(stepNumber);
              break;
            }
            case "Action": {
              yield* s.run(storyContext).pipe(Effect.mapError((cause) => fail(String(cause))));
              yield* settle(stepNumber);
              break;
            }
          }
        });

        const run = Effect.gen(function* () {
          for (const [index, s] of steps.entries()) {
            yield* runStep(s, index + 1);
          }

          if (unassertedRejection !== undefined) {
            return yield* rejectionNotAsserted(unassertedRejection);
          }

          const problems: Array<string> = [];
          if (calls.length > 0) {
            problems.push(
              `unanswered provider calls: ${calls
                .map((c) => `${c.instanceId}.${c.op} ${summarize(c.args)}`)
                .join(", ")}`,
            );
          }
          if (options.allowOutboxFailures !== true) {
            const failedRows = yield* sql<{
              readonly effect_type: string;
              readonly status: string;
              readonly attempt_count: number;
              readonly last_error: string | null;
            }>`
              SELECT effect_type, status, attempt_count, last_error
              FROM orchestration_v2_effect_outbox
              WHERE status = 'failed'
                 OR (status != 'cancelled' AND attempt_count > 0 AND last_error IS NOT NULL)
            `.pipe(Effect.orDie);
            if (failedRows.length > 0) {
              problems.push(
                `failed outbox effects: ${failedRows
                  .map(
                    (r) =>
                      `${r.effect_type} [${r.status}, attempts=${r.attempt_count}] (${r.last_error ?? "unknown"})`,
                  )
                  .join(", ")}`,
              );
            }
          }
          if (problems.length > 0) {
            return yield* new StepFailed({
              step: steps.length,
              atEnd: true,
              message: problems.join("\n"),
              detail: problems.join("\n"),
            });
          }
        });

        return yield* run.pipe(
          Effect.catchTags({
            StepFailed: (failure) =>
              Effect.suspend(() => {
                const reports: Array<StepReport> = steps.map((s, i) => ({
                  step: i + 1,
                  kind: s._tag,
                  status: failure.atEnd
                    ? "passed"
                    : i + 1 < failure.step
                      ? "passed"
                      : i + 1 === failure.step
                        ? "failed"
                        : "not-run",
                  summary: describeStep(s),
                }));
                const committedEvents: Record<string, Array<string>> = {};
                for (const tid of touchedThreads) {
                  committedEvents[tid] = (eventsByThread.get(tid) ?? []).map((e) => e.type);
                }
                return Effect.fail(
                  new StoryFailure({
                    step: failure.step,
                    reason: failure.message,
                    message: `${failure.message}\n${renderReport(failure, reports, committedEvents, calls)}`,
                    steps: reports,
                    events: committedEvents,
                  }),
                );
              }),
          }),
        );
      }),
    );
};

export const Story = {
  make,
  given,
  givenEvents,
  when,
  rejected,
  events,
  eventsExact,
  call: callStep,
  succeed,
  fail: failStep,
  die: dieStep,
  emit,
  projection,
  runs,
  advance,
  reconcile,
  action,
  runningTurn,
};
