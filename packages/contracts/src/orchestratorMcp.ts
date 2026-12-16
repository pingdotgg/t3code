import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Struct from "effect/Struct";

import { AuthMcpClientAccess } from "./auth.ts";
import {
  ContextTransferId,
  EnvironmentId,
  GitRefName,
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  PipelineId,
  PipelineRunId,
  PipelineStepId,
  PositiveInt,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  SecretRef,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import {
  PipelinePauseReason,
  PipelineRevisionAuthor,
  PipelineRunStatus,
  PipelineRunStepStatus,
} from "./pipeline.ts";
import {
  ScheduledTask,
  ScheduledTaskRunStatus,
  ScheduledTaskSchedule,
  ScheduledTaskUpsertSchedule,
} from "./scheduledTask.ts";
import { ProviderInteractionMode, ProviderRequestKind, RuntimeMode } from "./providerPolicy.ts";
import { PullRequestState } from "./pullRequest.ts";
import {
  ThreadLinkedPullRequest,
  ThreadPullRequestKey,
  ThreadPullRequestLinkSource,
} from "./threadPullRequest.ts";
import { secretRequestPageUrl } from "./secretRequest.ts";
import { hasOnlyPairedSurrogates } from "./threadMetadataMcp.ts";
import { LastThreadTitleRegeneration, ThreadTitleRegeneration } from "./threadTitle.ts";
import {
  ThreadGroup,
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  OrchestrationV2DelegatedFrom,
  OrchestrationV2AdmissionWait,
  OrchestrationV2RunStatus,
  OrchestrationV2ThreadPipeline,
  OrchestrationV2TurnItemStatus,
  isProviderNativeSubagentThread,
} from "./orchestrationV2.ts";
import {
  ProviderOptionSelection,
  ProviderOptionSelections,
  ProviderOptionSelectionValue,
} from "./model.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

const OrchestratorMcpPrompt = TrimmedNonEmptyString.check(Schema.isMaxLength(120_000));
const OrchestratorMcpTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(512));
export const OrchestratorMcpClientRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(256))
  .check(
    Schema.makeFilter((value) =>
      hasOnlyPairedSurrogates(value)
        ? true
        : "clientRequestId must contain valid paired Unicode surrogates.",
    ),
  )
  .annotate({ description: "Reuse it to retry the same call. A new call gets a new key." });

// OpenCode 1.15 serializes nested MCP union objects as JSON strings; decode that form at the boundary.
const OrchestratorMcpScheduleFromJsonString = Schema.fromJsonString(
  ScheduledTaskUpsertSchedule,
).annotate({
  description: "JSON-text schedule. Prefer the object form.",
});

const OrchestratorMcpSchedule = Schema.Union([
  ScheduledTaskUpsertSchedule,
  OrchestratorMcpScheduleFromJsonString,
]).annotate({
  description:
    "Trigger: {type:'interval',everyMs}, {type:'fixed_time',timeOfDay,weekdays?}, {type:'once',runAt}, or {type:'webhook'}.",
});

const OrchestratorMcpTargetOptionsFromRecord = Schema.Record(
  Schema.String,
  ProviderOptionSelectionValue,
).pipe(
  Schema.decodeTo(
    Schema.Array(ProviderOptionSelection),
    SchemaTransformation.transformEffect({
      decode: (record) =>
        Effect.succeed(Object.entries(record).map(([id, value]) => ({ id, value }))),
      encode: (selections: ReadonlyArray<ProviderOptionSelection>) =>
        Effect.succeed(
          Object.fromEntries(selections.map((selection) => [selection.id, selection.value])),
        ),
    }),
  ),
);

export const OrchestratorMcpTargetOptions = Schema.Union([
  Schema.Array(ProviderOptionSelection),
  OrchestratorMcpTargetOptionsFromRecord,
]);
export type OrchestratorMcpTargetOptions = typeof OrchestratorMcpTargetOptions.Type;

const OrchestratorMcpModelSelectionJsonSchema = Schema.toJsonSchemaDocument(
  Schema.Struct({
    instanceId: Schema.String,
    model: Schema.String,
    options: Schema.optional(Schema.NullOr(ProviderOptionSelections)),
  }),
).schema;

// Advertise the canonical shape, but decode with ModelSelection so legacy `provider` calls still work.
export const OrchestratorMcpModelSelection = Schema.Any.check(
  Schema.makeFilter(() => true, { toJsonSchema: () => OrchestratorMcpModelSelectionJsonSchema }),
).pipe(Schema.decodeTo(ModelSelection, SchemaTransformation.passthrough({ strict: false })));

export const OrchestratorMcpTarget = Schema.Struct({
  providerInstanceId: Schema.optional(
    ProviderInstanceId.annotate({
      description: "Provider instance id from `orchestrator_capabilities`.",
    }),
  ),
  driverKind: Schema.optional(
    ProviderDriverKind.annotate({
      description: "Prefer `providerInstanceId`.",
    }),
  ),
  model: Schema.optional(TrimmedNonEmptyString),
  options: Schema.optional(
    OrchestratorMcpTargetOptions.annotate({
      description:
        "Ids vary by provider; see `orchestrator_capabilities`. Given values override inherited. [] or {} clears.",
    }),
  ),
  environmentId: Schema.optional(
    EnvironmentId.annotate({
      description:
        "Linked environment to run in. Provider and model default to yours; others come from `orchestrator_capabilities` with this `environmentId`.",
    }),
  ),
  projectId: Schema.optional(
    ProjectId.annotate({
      description:
        "With `environmentId`: its project to run in. Default: the one with this project's repository.",
    }),
  ),
});
export type OrchestratorMcpTarget = typeof OrchestratorMcpTarget.Type;

export const OrchestratorMcpRuntimeMode = Schema.Union([Schema.Literal("inherit"), RuntimeMode]);
export type OrchestratorMcpRuntimeMode = typeof OrchestratorMcpRuntimeMode.Type;

export const OrchestratorMcpInteractionMode = Schema.Union([
  Schema.Literal("inherit"),
  ProviderInteractionMode,
]);
export type OrchestratorMcpInteractionMode = typeof OrchestratorMcpInteractionMode.Type;

export const OrchestratorMcpTaskRole = Schema.Literals([
  "implementation",
  "research",
  "review",
  "design",
  "test",
  "general",
]);
export type OrchestratorMcpTaskRole = typeof OrchestratorMcpTaskRole.Type;

export const OrchestratorMcpDelegatedTaskStatus = Schema.Literals([
  "queued",
  "starting",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export type OrchestratorMcpDelegatedTaskStatus = typeof OrchestratorMcpDelegatedTaskStatus.Type;

export const OrchestratorMcpTerminalDelegatedTaskStatus = Schema.Literals([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export type OrchestratorMcpTerminalDelegatedTaskStatus =
  typeof OrchestratorMcpTerminalDelegatedTaskStatus.Type;

export const OrchestratorMcpDelegateTaskInput = Schema.Struct({
  task: OrchestratorMcpPrompt,
  // Some providers send the whole target object as JSON text.
  target: Schema.optional(
    Schema.Union([OrchestratorMcpTarget, Schema.fromJsonString(OrchestratorMcpTarget)]),
  ),
  title: Schema.optional(OrchestratorMcpTitle),
  role: Schema.optional(OrchestratorMcpTaskRole),
  isolation: Schema.optional(
    Schema.Literals(["shared", "worktree"]).annotate({
      description:
        "'shared' (default): parent checkout. 'worktree': new prepared checkout from the parent commit, for a separate checkout or PR per child. Uncommitted edits stay out.",
    }),
  ),
  mode: Schema.optional(
    Schema.Literals(["async", "wait"]).annotate({
      description:
        "Default 'async'. 'wait' only if this turn needs the result. A question or approval ends the wait.",
    }),
  ),
  timeoutMs: Schema.optional(Schema.Finite).annotate({
    description: "Mode 'wait' only. At most 45 s. A timeout does not cancel the child.",
  }),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  runtimeMode: Schema.optional(
    OrchestratorMcpRuntimeMode.annotate({
      description:
        "Omit unless the user asks for a supervised child. Narrow modes pause for human approval, not read-only. Above yours is rejected.",
    }),
  ),
  interactionMode: Schema.optional(OrchestratorMcpInteractionMode),
});
export type OrchestratorMcpDelegateTaskInput = typeof OrchestratorMcpDelegateTaskInput.Type;

/** Why `t3_thread_send` refused a thread whose turn waits on these live questions. */
export const orchestratorMcpQuestionBlocksSend = (
  threadId: string,
  requestIds: ReadonlyArray<string>,
): string =>
  `Nothing was sent: thread ${threadId} is waiting on a question, and a message cannot reach it. Read the question with t3_pending_request action read, threadId ${threadId}, and requestId ${requestIds.join(" or ")}. Answer it with action respond only when the answer follows from the user's instructions; otherwise ask the user. Never guess an answer.`;

/** Why `t3_thread_send` refused a subagent its provider runs. Nothing was sent or claimed. */
export const orchestratorMcpReadOnlySubagentSend = (input: {
  readonly threadId: string;
  readonly parentThreadId: string | null;
  readonly callerIsParent: boolean;
}): string => {
  const next = input.callerIsParent
    ? " It is your own subagent: use your provider's subagent tool if it can still reach it."
    : input.parentThreadId === null
      ? ""
      : ` To change its work, message its parent thread ${input.parentThreadId}.`;
  return `Nothing was sent: thread ${input.threadId} is a subagent its provider runs, so it is read-only. Do not send to it again. t3_thread_read shows its work.${next}`;
};

const OrchestratorMcpThreadReadOnly = Schema.optional(Schema.Literal(true)).annotate({
  description:
    "A subagent its provider runs. Read it, but t3_thread_send refuses it; to change its work, message its parent thread. Absent when the thread takes messages.",
});

/** `readOnly` for a list or read result: set only on provider-run subagents. */
export const orchestratorMcpThreadReadOnly = (
  thread: Parameters<typeof isProviderNativeSubagentThread>[0],
): { readonly readOnly?: true } =>
  isProviderNativeSubagentThread(thread) ? { readOnly: true } : {};

// Set only on results for still-running tasks whose completion will wake the parent.
export const ORCHESTRATOR_MCP_RUNNING_TASK_NEXT =
  "Completion wakes this thread. Do not wait on it or poll it. Continue other work, and end your turn when none is left.";
// A string, not a literal: linked environments on other versions send their own wording.
const OrchestratorMcpRunningTaskNext = Schema.String;

// Optional: linked environments on older versions omit it.
const OrchestratorMcpExecutedModel = Schema.NullOr(Schema.String).annotate({
  description:
    "Model the provider reported running, or null when unavailable. Can differ from the requested `model`.",
});

export const OrchestratorMcpDelegateTaskResult = Schema.Struct({
  taskId: NodeId,
  /** Null for a task that runs in a linked environment; see `remoteChild`. */
  childThreadId: Schema.NullOr(ThreadId),
  /** The linked environment and thread a remote task runs as. */
  remoteChild: Schema.optional(
    Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId, label: Schema.String }),
  ),
  link: Schema.optional(Schema.String),
  childRunId: Schema.NullOr(RunId),
  childNodeId: NodeId,
  status: OrchestratorMcpDelegatedTaskStatus.annotate({
    description:
      "starting means the child's provider has not started its turn yet, so no work has begun.",
  }),
  workState: Schema.Literals(["queued", "working", "waiting_for_children", "result_available"]),
  /** On a queued task: "capacity" waits for a free turn slot, "host_load" for the host to calm down. */
  admissionWait: Schema.optional(OrchestrationV2AdmissionWait),
  hasPendingChildRuns: Schema.Boolean,
  latestTerminalRunId: Schema.NullOr(RunId),
  latestTerminalStatus: Schema.NullOr(OrchestratorMcpTerminalDelegatedTaskStatus),
  latestTerminalSummary: Schema.NullOr(Schema.String),
  latestTerminalResultContextTransferId: Schema.NullOr(ContextTransferId),
  providerInstanceId: ProviderInstanceId,
  model: Schema.NullOr(Schema.String),
  executedModel: Schema.optional(OrchestratorMcpExecutedModel),
  options: Schema.optional(Schema.Array(ProviderOptionSelection)),
  summary: Schema.NullOr(Schema.String),
  resultContextTransferId: Schema.NullOr(ContextTransferId),
  hasPendingQuestion: Schema.Boolean.annotate({
    description:
      "A question blocks the child and ends a wait. Answer via `t3_pending_request` on `childThreadId`, or the user does.",
  }),
  pendingApproval: Schema.NullOr(
    Schema.Struct({ requestId: RuntimeRequestId, kind: ProviderRequestKind, runId: RunId }),
  ).annotate({
    description: "Oldest pending approval, or null. Ends a wait. Grants no approval rights.",
  }),
  waitTimedOut: Schema.Boolean.annotate({
    description: "True only on the timed-out wait call. The child keeps running.",
  }),
  next: Schema.optional(OrchestratorMcpRunningTaskNext),
});
export type OrchestratorMcpDelegateTaskResult = typeof OrchestratorMcpDelegateTaskResult.Type;

export const OrchestratorMcpTaskStatusInput = Schema.Struct({
  taskId: NodeId,
});
export type OrchestratorMcpTaskStatusInput = typeof OrchestratorMcpTaskStatusInput.Type;

export const OrchestratorMcpTaskCancelInput = Schema.Struct({
  taskId: NodeId,
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpTaskCancelInput = typeof OrchestratorMcpTaskCancelInput.Type;

export const OrchestratorMcpTaskCancelResult = Schema.Struct({
  taskId: NodeId,
  status: Schema.Literals(["cancel_requested", "completed", "failed", "cancelled", "interrupted"]),
});
export type OrchestratorMcpTaskCancelResult = typeof OrchestratorMcpTaskCancelResult.Type;

export const OrchestratorMcpCreateThreadRequest = Schema.Struct({
  prompt: Schema.optional(OrchestratorMcpPrompt),
  title: Schema.optional(OrchestratorMcpTitle),
  target: Schema.optional(OrchestratorMcpTarget),
  runtimeMode: Schema.optional(OrchestratorMcpRuntimeMode),
  interactionMode: Schema.optional(OrchestratorMcpInteractionMode),
});
export type OrchestratorMcpCreateThreadRequest = typeof OrchestratorMcpCreateThreadRequest.Type;

export const OrchestratorMcpCreateThreadsInput = Schema.Struct({
  threads: Schema.Array(OrchestratorMcpCreateThreadRequest).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(20),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpCreateThreadsInput = typeof OrchestratorMcpCreateThreadsInput.Type;

export const OrchestratorMcpCreatedThreadStatus = Schema.Union([
  Schema.Literal("idle"),
  Schema.Literal("preparing"),
  OrchestratorMcpDelegatedTaskStatus,
  Schema.Literal("rolled_back"),
]);
export type OrchestratorMcpCreatedThreadStatus = typeof OrchestratorMcpCreatedThreadStatus.Type;

export const OrchestratorMcpCreatedThread = Schema.Struct({
  threadId: ThreadId,
  link: Schema.optional(Schema.String),
  runId: Schema.NullOr(RunId),
  status: OrchestratorMcpCreatedThreadStatus,
  title: Schema.String,
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
});
export type OrchestratorMcpCreatedThread = typeof OrchestratorMcpCreatedThread.Type;

export const OrchestratorMcpCreateThreadsResult = Schema.Struct({
  threads: Schema.Array(OrchestratorMcpCreatedThread),
});
export type OrchestratorMcpCreateThreadsResult = typeof OrchestratorMcpCreateThreadsResult.Type;

export const OrchestratorMcpThreadStatus = Schema.Union([
  Schema.Literal("idle"),
  OrchestrationV2RunStatus,
]);
export type OrchestratorMcpThreadStatus = typeof OrchestratorMcpThreadStatus.Type;

const OrchestratorMcpProjectTarget = Schema.optional(
  ProjectId.annotate({
    description: "Project to use. Default: your thread's project. Required outside a thread.",
  }),
);

/**
 * A linked environment to act in instead of this one. The tools that take it
 * forward the call there, where the link's access and the caller's own modes
 * both apply.
 */
export const OrchestratorMcpEnvironmentTarget = Schema.optional(
  EnvironmentId.annotate({
    description:
      "Linked environment to act in. Omit for this one. Ids are then that environment's.",
  }),
);

// Codex hides `minimum` and `maximum` from the model, so a value above the maximum clamps on
// decode instead of failing the call; pagination returns the rest. Values below 1 still fail:
// 0 asks for nothing, and answering it with one item would be a different request.
export const clampedPositiveInt = (maximum: number) =>
  PositiveInt.pipe(
    Schema.decodeTo(
      PositiveInt.check(Schema.isLessThanOrEqualTo(maximum)),
      SchemaTransformation.transform({
        decode: (value) => Math.min(value, maximum),
        encode: (value) => value,
      }),
    ),
  );

export const OrchestratorMcpThreadListInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  projectId: OrchestratorMcpProjectTarget,
  allProjects: Schema.optional(Schema.Boolean),
  statuses: Schema.optional(
    Schema.Array(OrchestratorMcpThreadStatus).check(Schema.isMaxLength(10)),
  ),
  titleContains: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  settled: Schema.optional(Schema.Boolean),
  snoozed: Schema.optional(Schema.Boolean),
  includeSubagents: Schema.optional(Schema.Boolean),
  cursor: Schema.optional(NonNegativeInt),
  limit: Schema.optional(clampedPositiveInt(100)),
});
export type OrchestratorMcpThreadListInput = typeof OrchestratorMcpThreadListInput.Type;

/** state is null until the host is read. */
export const OrchestratorMcpThreadPullRequest = Schema.Struct({
  ...ThreadPullRequestKey.fields,
  url: TrimmedNonEmptyString,
  source: ThreadPullRequestLinkSource,
  state: Schema.NullOr(PullRequestState),
  watching: Schema.Boolean,
  watchStartedAt: Schema.NullOr(IsoDateTime),
});
export type OrchestratorMcpThreadPullRequest = typeof OrchestratorMcpThreadPullRequest.Type;

/** Background work still open on the thread, as its provider reported it. */
export const OrchestratorMcpThreadBackgroundTask = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  kind: Schema.Literals(["subagent", "command", "monitor", "background_task"]),
  description: Schema.optional(TrimmedNonEmptyString),
  /** The agent waits on this command or monitor. Other kinds always hold the thread. */
  awaited: Schema.optional(Schema.Literal(true)),
  childThreadId: Schema.optional(ThreadId),
});
export type OrchestratorMcpThreadBackgroundTask = typeof OrchestratorMcpThreadBackgroundTask.Type;

export const OrchestratorMcpThreadListItem = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  link: Schema.optional(Schema.String),
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
  status: OrchestratorMcpThreadStatus,
  latestRunId: Schema.NullOr(RunId),
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  linkedPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
  /** Up to 5 open linked pull requests, watched first; list_thread_pull_requests pages all of them. */
  pullRequests: Schema.optional(Schema.Array(OrchestratorMcpThreadPullRequest)),
  pullRequestCount: Schema.optional(NonNegativeInt),
  openPullRequestCount: Schema.optional(NonNegativeInt),
  settled: Schema.Boolean,
  settledAt: Schema.NullOr(IsoDateTime),
  snoozed: Schema.Boolean,
  snoozedUntil: Schema.NullOr(IsoDateTime),
  /** Absent from linked environments that predate it. */
  pinned: Schema.optional(Schema.Boolean),
  group: Schema.optional(ThreadGroup),
  /** Absent from linked environments that predate it. */
  blockedOnThreadWait: Schema.optional(Schema.Boolean),
  /** Absent from linked environments that predate it. */
  pendingBackgroundTasks: Schema.optional(Schema.Array(OrchestratorMcpThreadBackgroundTask)),
  /** A question or approval waits on an answer. Absent from linked environments that predate it. */
  waitingForInput: Schema.optional(Schema.Boolean),
  parentThreadId: Schema.NullOr(ThreadId),
  relationshipToParent: Schema.NullOr(Schema.Literals(["fork", "subagent"])),
  readOnly: OrchestratorMcpThreadReadOnly,
  /** The linked environment's thread that delegated this one; absent otherwise. */
  delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
  pipeline: Schema.optional(OrchestrationV2ThreadPipeline).annotate({
    description:
      "Set when the thread belongs to a pipeline run: its coordinator chat (`stepId` null) or a step's thread. Absent: an ordinary chat.",
  }),
  itemCount: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestratorMcpThreadListItem = typeof OrchestratorMcpThreadListItem.Type;

export const OrchestratorMcpThreadListResult = Schema.Struct({
  /** null with `allProjects`. */
  projectId: Schema.NullOr(ProjectId),
  currentThreadId: Schema.NullOr(ThreadId),
  threads: Schema.Array(OrchestratorMcpThreadListItem),
  nextCursor: Schema.NullOr(NonNegativeInt),
  total: NonNegativeInt,
});
export type OrchestratorMcpThreadListResult = typeof OrchestratorMcpThreadListResult.Type;

export const OrchestratorMcpThreadReadInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: ThreadId.annotate({
    description: "Thread id (last segment of `t3-thread://v2/<envId>/<threadId>`).",
  }),
  itemId: Schema.optional(TurnItemId),
  textOffset: Schema.optional(NonNegativeInt),
  view: Schema.optional(Schema.Literals(["messages", "activity"])),
  afterPosition: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1))),
  beforePosition: Schema.optional(NonNegativeInt),
  limit: Schema.optional(clampedPositiveInt(100)).annotate({ description: "Max 100." }),
  runLimit: Schema.optional(clampedPositiveInt(50)).annotate({ description: "Max 50." }),
  maxCharsPerItem: Schema.optional(clampedPositiveInt(20_000)).annotate({
    description: "Max 20000.",
  }),
});
export type OrchestratorMcpThreadReadInput = typeof OrchestratorMcpThreadReadInput.Type;

export const OrchestratorMcpThreadDetail = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  link: Schema.optional(Schema.String),
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
  status: OrchestratorMcpThreadStatus,
  latestRunId: Schema.NullOr(RunId),
  activeRunId: Schema.NullOr(RunId),
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  linkedPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
  /** Up to 5 open linked pull requests, watched first, on the first page only; list_thread_pull_requests pages all of them. */
  pullRequests: Schema.optional(Schema.Array(OrchestratorMcpThreadPullRequest)),
  pullRequestCount: Schema.optional(NonNegativeInt),
  openPullRequestCount: Schema.optional(NonNegativeInt),
  titleRegeneration: Schema.NullOr(ThreadTitleRegeneration),
  lastTitleRegeneration: Schema.optional(Schema.NullOr(LastThreadTitleRegeneration)),
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  parentThreadId: Schema.NullOr(ThreadId),
  relationshipToParent: Schema.NullOr(Schema.Literals(["fork", "subagent"])),
  readOnly: OrchestratorMcpThreadReadOnly,
  /** The linked environment's thread that delegated this one; absent otherwise. */
  delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
  pipeline: Schema.optional(OrchestrationV2ThreadPipeline).annotate({
    description:
      "Set on a pipeline's parent thread (`stepId` null) and on each step's thread. Use `pipeline_status` with its `runId`.",
  }),
  runCount: NonNegativeInt,
  itemCount: NonNegativeInt,
  pendingRequestCount: NonNegativeInt,
  /** Live questions the active turn waits on; answer them with `t3_pending_request`. Absent when none. */
  pendingQuestionRequestIds: Schema.optional(Schema.Array(RuntimeRequestId)),
  archived: Schema.Boolean,
  settled: Schema.Boolean,
  settledAt: Schema.NullOr(IsoDateTime),
  snoozed: Schema.Boolean,
  snoozedUntil: Schema.NullOr(IsoDateTime),
  /** Absent from linked environments that predate it. */
  pinned: Schema.optional(Schema.Boolean),
  group: Schema.optional(ThreadGroup),
  /** Absent from linked environments that predate it. */
  blockedOnThreadWait: Schema.optional(Schema.Boolean),
  /** Absent from linked environments that predate it. */
  pendingBackgroundTasks: Schema.optional(Schema.Array(OrchestratorMcpThreadBackgroundTask)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestratorMcpThreadDetail = typeof OrchestratorMcpThreadDetail.Type;

export const OrchestratorMcpThreadRun = Schema.Struct({
  runId: RunId,
  ordinal: PositiveInt,
  status: OrchestrationV2RunStatus,
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
  executedModel: Schema.optional(OrchestratorMcpExecutedModel),
  requestedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
});
export type OrchestratorMcpThreadRun = typeof OrchestratorMcpThreadRun.Type;

export const OrchestratorMcpThreadTimelineItem = Schema.Struct({
  position: NonNegativeInt,
  visibility: Schema.Literals(["local", "inherited", "synthetic"]),
  sourceThreadId: ThreadId,
  itemId: TurnItemId,
  subagentId: Schema.optional(NodeId),
  runId: Schema.NullOr(RunId),
  messageId: Schema.NullOr(MessageId),
  createdBy: Schema.NullOr(OrchestrationV2Actor),
  creationSource: Schema.NullOr(OrchestrationV2CreationSource),
  senderThreadId: Schema.optional(ThreadId),
  type: Schema.String,
  status: OrchestrationV2TurnItemStatus,
  title: Schema.NullOr(Schema.String),
  text: Schema.NullOr(Schema.String),
  textTruncated: Schema.Boolean,
  nextTextOffset: Schema.optional(Schema.NullOr(NonNegativeInt)),
  updatedAt: IsoDateTime,
});
export type OrchestratorMcpThreadTimelineItem = typeof OrchestratorMcpThreadTimelineItem.Type;

export const OrchestratorMcpThreadReadResult = Schema.Struct({
  thread: OrchestratorMcpThreadDetail,
  recentRuns: Schema.Array(OrchestratorMcpThreadRun),
  items: Schema.Array(OrchestratorMcpThreadTimelineItem),
  nextPosition: Schema.NullOr(NonNegativeInt),
  hasMore: Schema.Boolean,
  /** null when nothing is older than the page. Missing from peers that only read forward. */
  earlierPosition: Schema.optional(Schema.NullOr(NonNegativeInt)),
  /** How to read the rest of cut-off items; present only when an item has `textTruncated`. */
  note: Schema.optional(Schema.String),
});
export type OrchestratorMcpThreadReadResult = typeof OrchestratorMcpThreadReadResult.Type;

export const OrchestratorMcpThreadSendInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: ThreadId,
  message: OrchestratorMcpPrompt,
  mode: Schema.optional(Schema.Literals(["auto", "queue", "steer", "restart"])),
  freshContext: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Start a new provider session without the thread's earlier context, like /clear. Never steers.",
    }),
  ),
  outputSchema: Schema.optional(
    Schema.Record(Schema.String, Schema.Json).annotate({
      description:
        "JSON Schema for a result the turn must return as data, read back as `output` from `t3_thread_wait`. Never steers.",
    }),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpThreadSendInput = typeof OrchestratorMcpThreadSendInput.Type;

export const OrchestratorMcpThreadSendResult = Schema.Struct({
  threadId: ThreadId,
  link: Schema.optional(Schema.String),
  messageId: MessageId,
  runId: RunId,
  taskId: Schema.optional(NodeId),
  status: OrchestrationV2RunStatus,
  delivery: Schema.Literals(["started", "queued", "steered", "restarted"]),
  /** With `steered`: whether the provider has read the message yet. */
  read: Schema.optional(Schema.Boolean),
  /** Set on a queued run that waits for the host, not behind another turn of the thread. */
  admissionWait: Schema.optional(OrchestrationV2AdmissionWait),
});
export type OrchestratorMcpThreadSendResult = typeof OrchestratorMcpThreadSendResult.Type;

export const OrchestratorMcpThreadWaitInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: ThreadId,
  runId: Schema.optional(RunId),
  timeoutMs: Schema.optional(Schema.Finite).annotate({
    description: "Default 30000, max 45000.",
  }),
  untilDelegatedWorkSettled: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Also wait for its delegated and background tasks and their completions to settle. `resultRun` then names the run with its final answer.",
    }),
  ),
  untilOutput: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Also wait for the `output` the run was asked for, which a later turn may submit.",
    }),
  ),
});
export type OrchestratorMcpThreadWaitInput = typeof OrchestratorMcpThreadWaitInput.Type;

export const OrchestratorMcpThreadWaitResult = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  status: OrchestratorMcpThreadStatus,
  timedOut: Schema.Boolean,
  next: Schema.optional(OrchestratorMcpRunningTaskNext),
  /** With untilDelegatedWorkSettled, once settled: the run whose reply is the thread's result. */
  resultRun: Schema.optional(Schema.Struct({ runId: RunId, status: OrchestrationV2RunStatus })),
  /** What the run returned against the `outputSchema` it was sent with. Absent until submitted. */
  output: Schema.optional(Schema.Json),
});
export type OrchestratorMcpThreadWaitResult = typeof OrchestratorMcpThreadWaitResult.Type;

export const OrchestratorMcpThreadInterruptInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: ThreadId,
  runId: Schema.optional(RunId),
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
  /**
   * Stop the thread as its Stop button does instead: interrupt its running
   * turn whichever run that is, hold its queued messages, end its pull request
   * watches and stop every task it delegated. `runId` is then not used.
   */
  stop: Schema.optional(Schema.Boolean),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpThreadInterruptInput = typeof OrchestratorMcpThreadInterruptInput.Type;

export const OrchestratorMcpThreadInterruptResult = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  status: Schema.Union([
    Schema.Literal("interrupt_requested"),
    Schema.Literal("no_active_run"),
    Schema.Literals(["completed", "failed", "cancelled", "interrupted", "rolled_back"]),
  ]),
});
export type OrchestratorMcpThreadInterruptResult = typeof OrchestratorMcpThreadInterruptResult.Type;

export const OrchestratorMcpThreadForceStopInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: ThreadId,
  runId: RunId.annotate({
    description: "The run that ignored Stop. Force stop refuses if a newer run has started.",
  }),
});
export type OrchestratorMcpThreadForceStopInput = typeof OrchestratorMcpThreadForceStopInput.Type;

export const OrchestratorMcpCapabilitiesInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  search: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
      description: "Match model ids and labels. Replaces the short list.",
    }),
  ),
  refresh: Schema.optional(
    Schema.Boolean.annotate({
      description: "Re-probe provider model catalogs.",
    }),
  ),
});
export type OrchestratorMcpCapabilitiesInput = typeof OrchestratorMcpCapabilitiesInput.Type;

export const OrchestratorMcpModelOption = Schema.Struct({
  id: Schema.String,
  values: Schema.Array(ProviderOptionSelectionValue),
  default: Schema.optional(ProviderOptionSelectionValue),
});
export type OrchestratorMcpModelOption = typeof OrchestratorMcpModelOption.Type;

export const OrchestratorMcpProviderCapability = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  driverKind: ProviderDriverKind,
  displayName: Schema.NullOr(Schema.String),
  models: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      /** Omitted when it only restates the id. */
      label: Schema.optional(Schema.String),
      options: Schema.optional(Schema.Array(OrchestratorMcpModelOption)),
      /** Set only on the user's favorite models. */
      favorite: Schema.optional(Schema.Literal(true)),
    }),
  ),
  /** Models left out of `models`: unlisted visible models, or matches past the cap with `search`. */
  omittedModels: Schema.optional(NonNegativeInt),
  runtimeModes: Schema.optional(Schema.Array(RuntimeMode)),
  canRunChildTask: Schema.Boolean,
  canRunCrossProviderChildTask: Schema.Boolean,
  constraints: Schema.Array(Schema.String),
});
export type OrchestratorMcpProviderCapability = typeof OrchestratorMcpProviderCapability.Type;

/** One message of a conversation moved here from another environment. */
export const OrchestratorMcpImportedMessage = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String.check(Schema.isMaxLength(200_000)),
  createdAt: IsoDateTime,
});
export type OrchestratorMcpImportedMessage = typeof OrchestratorMcpImportedMessage.Type;

export const MAX_HANDOFF_SUBAGENT_BRANCHES = 500;

export const OrchestratorMcpThreadImportInput = Schema.Struct({
  group: Schema.optional(ThreadGroup),
  /** Where the conversation comes from; with `handoffId`, this names the import. */
  source: Schema.Struct({
    environmentId: EnvironmentId,
    threadId: ThreadId,
    handoffId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  }),
  projectId: ProjectId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  modelSelection: ModelSelection,
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  /** The checkout the thread works in here, already prepared. Omit for the project root. */
  worktreePath: Schema.optional(TrimmedNonEmptyString),
  branch: Schema.optional(GitRefName),
  /**
   * The thread's git work, uploaded with t3_attachment_prepare_upload: a
   * bundle of its branch and working tree. It lands in a new worktree here,
   * which the thread then works in; worktreePath must then be omitted.
   */
  bundle: Schema.optional(
    Schema.Struct({
      attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
      branch: Schema.NullOr(GitRefName),
      tip: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
      snapshot: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
    }),
  ),
  // Older receivers reject unknown top-level arguments, but silently discard nested fields.
  subagentBranches: Schema.optional(
    Schema.Array(
      Schema.Struct({
        branch: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
        commit: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
      }),
    ).check(Schema.isMaxLength(MAX_HANDOFF_SUBAGENT_BRANCHES)),
  ),
  messages: Schema.Array(OrchestratorMcpImportedMessage).check(Schema.isMaxLength(2_000)),
  /** Sent as the thread's first message here, so its agent picks up where it left off. */
  continuationPrompt: Schema.optional(OrchestratorMcpPrompt),
});
export type OrchestratorMcpThreadImportInput = typeof OrchestratorMcpThreadImportInput.Type;

/** The message that starts a moved thread's first turn where it landed. */
export const threadMoveMessageId = (threadId: ThreadId) => MessageId.make(`${threadId}:continue`);

/**
 * Whether a user message is the one a move started the thread with. It names the thread it
 * came from as its sender, and clients draw it as a divider instead of a message.
 */
export const isThreadMoveMessage = (message: {
  readonly id: string;
  readonly linkedSender?: unknown;
}): boolean =>
  message.linkedSender !== undefined && /^thread:import:[0-9a-f]+:continue$/.test(message.id);

export const OrchestratorMcpThreadImportResult = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  /** False when this import already happened; the thread is returned as it is. */
  created: Schema.Boolean,
  runId: Schema.NullOr(RunId),
});
export type OrchestratorMcpThreadImportResult = typeof OrchestratorMcpThreadImportResult.Type;

export const OrchestratorMcpThreadHandoffInput = Schema.Struct({
  environmentId: Schema.optional(
    EnvironmentId.annotate({
      description: "Suggested machine, linked or not. Omit to let the user pick.",
    }),
  ),
  projectId: Schema.optional(
    ProjectId.annotate({
      description: "That environment's project; omit for the one with this thread's repository.",
    }),
  ),
  continuationPrompt: Schema.optional(
    OrchestratorMcpPrompt.annotate({
      description: "What is left to do.",
    }),
  ),
});
export type OrchestratorMcpThreadHandoffInput = typeof OrchestratorMcpThreadHandoffInput.Type;

export const OrchestratorMcpThreadHandoffResult = Schema.Struct({
  /** The user was asked; the thread moves only if they accept. */
  state: Schema.Literal("proposed"),
  /** The suggested environment, when one was named. */
  environmentId: Schema.NullOr(EnvironmentId),
  label: Schema.NullOr(Schema.String),
  message: Schema.String,
});
export type OrchestratorMcpThreadHandoffResult = typeof OrchestratorMcpThreadHandoffResult.Type;

export const OrchestratorMcpEnvironmentLink = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  /** Whether it answered just now. An expired link must be linked again there. */
  status: Schema.Literals(["reachable", "unreachable", "expired"]),
  /** The most the linked environment lets this one's agents do there. */
  access: AuthMcpClientAccess,
  expiresAt: IsoDateTime,
  lastError: Schema.NullOr(Schema.String),
});
export type OrchestratorMcpEnvironmentLink = typeof OrchestratorMcpEnvironmentLink.Type;

export const OrchestratorMcpEnvironmentLinksResult = Schema.Struct({
  environmentId: EnvironmentId,
  links: Schema.Array(OrchestratorMcpEnvironmentLink),
  /** What to do when the machine the user means is not among `links`. */
  notListed: Schema.String,
});
export type OrchestratorMcpEnvironmentLinksResult =
  typeof OrchestratorMcpEnvironmentLinksResult.Type;

export const OrchestratorMcpCapabilitiesResult = Schema.Struct({
  parentThreadId: Schema.NullOr(ThreadId),
  inheritedProviderInstanceId: Schema.NullOr(ProviderInstanceId),
  inheritedModel: Schema.NullOr(Schema.String),
  inheritedOptions: Schema.optional(Schema.Array(ProviderOptionSelection)),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  providers: Schema.Array(OrchestratorMcpProviderCapability),
  features: Schema.Struct({
    appOwnedSubagents: Schema.Boolean,
    asyncPolling: Schema.Boolean,
    cancellation: Schema.Boolean,
    batchThreadCreation: Schema.Boolean,
    threadManagement: Schema.Boolean,
    incrementalThreadRead: Schema.Boolean,
    scheduledTasks: Schema.Boolean,
    maxBatchThreads: Schema.Number,
  }),
});
export type OrchestratorMcpCapabilitiesResult = typeof OrchestratorMcpCapabilitiesResult.Type;

export const OrchestratorMcpScheduleTaskInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  projectId: OrchestratorMcpProjectTarget,
  prompt: OrchestratorMcpPrompt,
  schedule: OrchestratorMcpSchedule,
  title: Schema.optional(OrchestratorMcpTitle),
  enabled: Schema.optional(Schema.Boolean.annotate({ description: "Default true." })),
  bindToCurrentThread: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Post here, else new thread per run. Unset: true in own project; updates keep it.",
    }),
  ),
  freshSession: Schema.optional(
    Schema.Boolean.annotate({
      description: "Runs share one thread, each in a fresh session.",
    }),
  ),
  sendMode: Schema.optional(
    Schema.Literals(["queue", "auto"]).annotate({
      description: "Use `auto` when the bound thread's agent waits in one long turn.",
    }),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpScheduleTaskInput = typeof OrchestratorMcpScheduleTaskInput.Type;

/** `schedule_task` creates a task, or updates one when `scheduledTaskId` is given. */
export const OrchestratorMcpSaveScheduledTaskInput = Schema.Struct({
  ...OrchestratorMcpScheduleTaskInput.fields,
  scheduledTaskId: Schema.optional(ScheduledTaskId),
  prompt: Schema.optional(OrchestratorMcpPrompt),
  schedule: Schema.optional(OrchestratorMcpSchedule),
});
export type OrchestratorMcpSaveScheduledTaskInput =
  typeof OrchestratorMcpSaveScheduledTaskInput.Type;

export const OrchestratorMcpScheduledTask = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  title: Schema.String,
  prompt: Schema.optional(Schema.String).annotate({
    description: "Lists omit it unless `scheduledTaskId` is given.",
  }),
  enabled: Schema.Boolean,
  projectId: ProjectId,
  boundThreadId: Schema.NullOr(ThreadId),
  freshSession: Schema.Boolean,
  sendMode: ScheduledTask.fields.sendMode,
  schedule: ScheduledTaskSchedule,
  nextRunAt: Schema.NullOr(IsoDateTime),
  lastRunStatus: ScheduledTaskRunStatus,
  lastRunQueued: ScheduledTask.fields.lastRunQueued,
  webhookUrl: Schema.optional(Schema.String).annotate({
    description:
      "Webhook bearer URL, returned only on task creation to callers allowed to run it. Lists and updates omit it; the user can copy it from Settings. Creation may omit it without T3 Connect remote access or run permission.",
  }),
  webhookSignature: Schema.optional(Schema.Literals(["none", "set"])),
  blockedByPolicy: Schema.optional(Schema.String).annotate({
    description: "Present when an administrator's policy stops this task from running.",
  }),
});
export type OrchestratorMcpScheduledTask = typeof OrchestratorMcpScheduledTask.Type;

export const OrchestratorMcpScheduleTaskResult = OrchestratorMcpScheduledTask;
export type OrchestratorMcpScheduleTaskResult = typeof OrchestratorMcpScheduleTaskResult.Type;

export const OrchestratorMcpListScheduledTasksInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  projectId: Schema.optional(
    ProjectId.annotate({
      description: "Default: your thread's project, or all outside a thread.",
    }),
  ),
  scheduledTaskId: Schema.optional(ScheduledTaskId),
});
export type OrchestratorMcpListScheduledTasksInput =
  typeof OrchestratorMcpListScheduledTasksInput.Type;

export const OrchestratorMcpListScheduledTasksResult = Schema.Struct({
  tasks: Schema.Array(OrchestratorMcpScheduledTask),
});
export type OrchestratorMcpListScheduledTasksResult =
  typeof OrchestratorMcpListScheduledTasksResult.Type;

export const OrchestratorMcpUpdateScheduledTaskInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  scheduledTaskId: ScheduledTaskId,
  prompt: Schema.optional(OrchestratorMcpPrompt),
  title: Schema.optional(OrchestratorMcpTitle),
  schedule: Schema.optional(OrchestratorMcpSchedule),
  enabled: Schema.optional(Schema.Boolean),
  bindToCurrentThread: Schema.optional(Schema.Boolean),
  freshSession: Schema.optional(Schema.Boolean),
  sendMode: OrchestratorMcpScheduleTaskInput.fields.sendMode,
});
export type OrchestratorMcpUpdateScheduledTaskInput =
  typeof OrchestratorMcpUpdateScheduledTaskInput.Type;

// Not trimmed: whitespace in a password matters. The check stays out of the advertised schema.
const PastedSecretValue = Schema.String.check(
  Schema.makeFilter((value: string) => value.length > 0, { expected: "a non-empty string" }),
);
export const OrchestratorMcpListPipelinesResult = Schema.Struct({
  pipelines: Schema.Array(
    Schema.Struct({
      pipelineId: PipelineId,
      name: Schema.String,
      promptOptional: Schema.Boolean,
      steps: Schema.Array(
        Schema.Struct({
          stepId: PipelineStepId,
          name: Schema.String,
          providerInstanceId: ProviderInstanceId,
          model: Schema.String,
          runtimeMode: RuntimeMode,
          pauseBefore: Schema.Boolean,
          compactAfterHandoff: Schema.Boolean,
        }),
      ),
    }),
  ),
});
export type OrchestratorMcpListPipelinesResult = typeof OrchestratorMcpListPipelinesResult.Type;

const OrchestratorMcpPipelineKey = TrimmedNonEmptyString.annotate({
  description: "Pipeline id or exact name, from `list_pipelines`.",
});

export const OrchestratorMcpListPipelinesInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
});
export type OrchestratorMcpListPipelinesInput = typeof OrchestratorMcpListPipelinesInput.Type;

export const OrchestratorMcpGetPipelineInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  pipeline: OrchestratorMcpPipelineKey,
});
export type OrchestratorMcpGetPipelineInput = typeof OrchestratorMcpGetPipelineInput.Type;

export const OrchestratorMcpPipeline = Schema.Struct({
  pipelineId: PipelineId,
  name: Schema.String,
  updatedAt: IsoDateTime,
  promptOptional: Schema.Boolean,
  defaultPrompt: Schema.String,
  steps: Schema.Array(
    Schema.Struct({
      stepId: PipelineStepId,
      name: Schema.String,
      providerInstanceId: ProviderInstanceId,
      model: Schema.String,
      options: Schema.Record(Schema.String, ProviderOptionSelectionValue),
      runtimeMode: RuntimeMode,
      skills: Schema.Array(Schema.String),
      promptTemplate: Schema.String,
      pauseBefore: Schema.Boolean,
      compactAfterHandoff: Schema.Boolean,
    }),
  ),
});
export type OrchestratorMcpPipeline = typeof OrchestratorMcpPipeline.Type;

// Every field is optional so an edit names only what it changes; the service enforces the rest.
const OrchestratorMcpPipelineStepFields = {
  name: Schema.optional(Schema.String),
  promptTemplate: Schema.optional(Schema.String),
  providerInstanceId: Schema.optional(ProviderInstanceId),
  model: Schema.optional(TrimmedNonEmptyString),
  options: Schema.optional(OrchestratorMcpTargetOptionsFromRecord),
  runtimeMode: Schema.optional(RuntimeMode),
  skills: Schema.optional(Schema.Array(Schema.String)),
  pauseBefore: Schema.optional(Schema.Boolean),
  compactAfterHandoff: Schema.optional(Schema.Boolean),
};

export const OrchestratorMcpSavePipelineInput = Schema.Struct({
  pipeline: Schema.optional(
    OrchestratorMcpPipelineKey.annotate({
      description: "Existing pipeline id or exact name to change. Omit to create one.",
    }),
  ),
  name: Schema.optional(Schema.String),
  promptOptional: Schema.optional(
    Schema.Boolean.annotate({ description: "True: a run may start without a prompt." }),
  ),
  defaultPrompt: Schema.optional(
    Schema.String.annotate({
      description: 'What {{input}} becomes when a run starts without a prompt. "" clears it.',
    }),
  ),
  steps: Schema.optional(
    Schema.Array(
      Schema.Struct({
        stepId: Schema.optional(TrimmedNonEmptyString),
        ...OrchestratorMcpPipelineStepFields,
      }),
    ),
  ),
  stepEdits: Schema.optional(
    Schema.Array(
      Schema.Struct({
        step: TrimmedNonEmptyString,
        ...OrchestratorMcpPipelineStepFields,
      }),
    ),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpSavePipelineInput = typeof OrchestratorMcpSavePipelineInput.Type;

export const OrchestratorMcpDeletePipelineInput = Schema.Struct({
  pipeline: OrchestratorMcpPipelineKey,
});
export type OrchestratorMcpDeletePipelineInput = typeof OrchestratorMcpDeletePipelineInput.Type;

export const OrchestratorMcpDeletePipelineResult = Schema.Struct({
  pipelineId: PipelineId,
  deleted: Schema.Boolean,
});
export type OrchestratorMcpDeletePipelineResult = typeof OrchestratorMcpDeletePipelineResult.Type;

export const OrchestratorMcpStartPipelineInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  pipeline: TrimmedNonEmptyString.annotate({
    description: "Pipeline id or exact name, from `list_pipelines`.",
  }),
  prompt: OrchestratorMcpPrompt.annotate({
    description: "The pipeline's input: what the first step works on.",
  }),
  projectId: OrchestratorMcpProjectTarget,
  worktree: Schema.optional(
    Schema.Boolean.annotate({
      description: "True: one new worktree for all steps instead of your checkout.",
    }),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpStartPipelineInput = typeof OrchestratorMcpStartPipelineInput.Type;

export const OrchestratorMcpPipelineRunInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  runId: PipelineRunId,
});
export type OrchestratorMcpPipelineRunInput = typeof OrchestratorMcpPipelineRunInput.Type;

export const OrchestratorMcpContinuePipelineInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  runId: PipelineRunId,
  stepIndex: NonNegativeInt.annotate({
    description: "The run's `currentStepIndex`. A stale index is rejected.",
  }),
});
export type OrchestratorMcpContinuePipelineInput = typeof OrchestratorMcpContinuePipelineInput.Type;

export const OrchestratorMcpRerunPipelineInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  runId: PipelineRunId,
  stepIndex: NonNegativeInt.annotate({
    description:
      "The step to run again, at or before `currentStepIndex`. Later steps run again too.",
  }),
});
export type OrchestratorMcpRerunPipelineInput = typeof OrchestratorMcpRerunPipelineInput.Type;

export const OrchestratorMcpRevisePipelineStepInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  runId: PipelineRunId,
  stepIndex: NonNegativeInt.annotate({
    description:
      "The step to send feedback to: one before `currentStepIndex`, or the current one once it has stopped or ended without handing off.",
  }),
  feedback: OrchestratorMcpPrompt.annotate({
    description:
      "The user's feedback, as they gave it. Include any quoted text they pointed at. It goes to that step's own thread.",
  }),
});
export type OrchestratorMcpRevisePipelineStepInput =
  typeof OrchestratorMcpRevisePipelineStepInput.Type;

export const OrchestratorMcpHandoffPipelineStepInput = Schema.Struct({
  output: OrchestratorMcpPrompt.annotate({
    description:
      "This step's complete result, as its prompt asks you to finish. The next step receives only this text.",
  }),
});
export type OrchestratorMcpHandoffPipelineStepInput =
  typeof OrchestratorMcpHandoffPipelineStepInput.Type;

export const OrchestratorMcpHandoffPipelineStepResult = Schema.Struct({
  runId: PipelineRunId,
  stepIndex: NonNegativeInt,
  next: Schema.String,
});
export type OrchestratorMcpHandoffPipelineStepResult =
  typeof OrchestratorMcpHandoffPipelineStepResult.Type;

export const OrchestratorMcpEscalateToPipelineCoordinatorInput = Schema.Struct({
  request: OrchestratorMcpPrompt.annotate({
    description:
      "What the user asked for, verbatim or as a faithful summary. Include any quoted text they pointed at.",
  }),
  reason: OrchestratorMcpTitle.annotate({
    description: "One short sentence on why this is outside this step's role.",
  }),
});
export type OrchestratorMcpEscalateToPipelineCoordinatorInput =
  typeof OrchestratorMcpEscalateToPipelineCoordinatorInput.Type;

export const OrchestratorMcpEscalateToPipelineCoordinatorResult = Schema.Struct({
  runId: PipelineRunId,
  coordinatorThreadId: ThreadId,
  link: Schema.String,
  next: Schema.String,
});
export type OrchestratorMcpEscalateToPipelineCoordinatorResult =
  typeof OrchestratorMcpEscalateToPipelineCoordinatorResult.Type;

export const OrchestratorMcpPipelineStep = Schema.Struct({
  index: NonNegativeInt,
  stepId: PipelineStepId,
  name: Schema.String,
  status: PipelineRunStepStatus,
  attempt: NonNegativeInt,
  threadId: Schema.NullOr(ThreadId),
  link: Schema.optional(Schema.String),
  outputPreview: Schema.NullOr(Schema.String),
  handedOff: Schema.optional(Schema.Boolean),
  error: Schema.NullOr(Schema.String),
});
export type OrchestratorMcpPipelineStep = typeof OrchestratorMcpPipelineStep.Type;

export const OrchestratorMcpPipelineRevision = Schema.Struct({
  stepIndex: NonNegativeInt,
  stepId: PipelineStepId,
  feedback: Schema.String,
  author: PipelineRevisionAuthor,
  createdAt: IsoDateTime,
});
export type OrchestratorMcpPipelineRevision = typeof OrchestratorMcpPipelineRevision.Type;

export const OrchestratorMcpPipelineRun = Schema.Struct({
  runId: PipelineRunId,
  pipelineId: Schema.NullOr(PipelineId),
  name: Schema.String,
  projectId: ProjectId,
  threadId: ThreadId,
  link: Schema.optional(Schema.String),
  status: PipelineRunStatus,
  pauseReason: Schema.NullOr(PipelinePauseReason),
  error: Schema.NullOr(Schema.String),
  currentStepIndex: NonNegativeInt,
  steps: Schema.Array(OrchestratorMcpPipelineStep),
  revisions: Schema.Array(OrchestratorMcpPipelineRevision),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
});
export type OrchestratorMcpPipelineRun = typeof OrchestratorMcpPipelineRun.Type;

const RequestSecretFields = Schema.Array(
  Schema.Struct({
    name: TrimmedNonEmptyString.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]{0,31}$/)),
    label: TrimmedNonEmptyString,
    placeholder: Schema.optional(TrimmedNonEmptyString),
    secret: Schema.optional(Schema.Boolean).annotate({
      description: "false shows the typed value, e.g. an email.",
    }),
    optional: Schema.optional(Schema.Boolean).annotate({
      description: "true: may be left empty, then missing from `files`.",
    }),
  }),
)
  .check(Schema.isMinLength(1), Schema.isMaxLength(8))
  .check(
    Schema.makeFilter((fields) =>
      new Set(fields.map((field) => field.name)).size === fields.length
        ? true
        : "Field names must be unique.",
    ),
  );

export const OrchestratorMcpPipelineRunAttention = Schema.Literals([
  ...PipelinePauseReason.literals,
  "pending_request",
  "possibly_stuck",
]).annotate({
  description:
    "Why the run waits for the user: a pause reason, `pending_request` when the running step's thread has an open approval or question, or `possibly_stuck` for a step without a handoff whose background work ran for hours. Null: nothing to do.",
});
export type OrchestratorMcpPipelineRunAttention = typeof OrchestratorMcpPipelineRunAttention.Type;

export const OrchestratorMcpListPipelineRunsInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  pipeline: Schema.optional(OrchestratorMcpPipelineKey),
  projectId: Schema.optional(ProjectId.annotate({ description: "Default: every project." })),
  statuses: Schema.optional(Schema.Array(PipelineRunStatus).check(Schema.isMaxLength(4))),
  needsAttention: Schema.optional(
    Schema.Boolean.annotate({ description: "True: only runs waiting for the user." }),
  ),
  cursor: Schema.optional(NonNegativeInt),
  limit: Schema.optional(clampedPositiveInt(50)).annotate({
    description: "Max runs, 1 to 50. Default 20.",
  }),
});
export type OrchestratorMcpListPipelineRunsInput = typeof OrchestratorMcpListPipelineRunsInput.Type;

/** `pipeline_status` without output previews and feedback, so a page of runs stays small. */
export const OrchestratorMcpPipelineRunListItem = OrchestratorMcpPipelineRun.mapFields(
  Struct.omit(["revisions"]),
).mapFields(
  Struct.assign({
    attention: Schema.NullOr(OrchestratorMcpPipelineRunAttention),
    steps: Schema.Array(OrchestratorMcpPipelineStep.mapFields(Struct.omit(["outputPreview"]))),
  }),
);
export type OrchestratorMcpPipelineRunListItem = typeof OrchestratorMcpPipelineRunListItem.Type;

export const OrchestratorMcpListPipelineRunsResult = Schema.Struct({
  runs: Schema.Array(OrchestratorMcpPipelineRunListItem),
  nextCursor: Schema.NullOr(NonNegativeInt),
  total: NonNegativeInt,
});
export type OrchestratorMcpListPipelineRunsResult =
  typeof OrchestratorMcpListPipelineRunsResult.Type;

export const OrchestratorMcpRequestSecretInput = Schema.Struct({
  label: TrimmedNonEmptyString.annotate({
    description: "Card title, such as 'GitHub webhook secret'.",
  }),
  reason: TrimmedNonEmptyString.annotate({
    description: "What it is for and where to get it. A link goes in `url`.",
  }),
  url: Schema.optional(
    TrimmedNonEmptyString.check(
      Schema.makeFilter((value) => secretRequestPageUrl(value) !== null, {
        expected: "an http(s) URL",
      }),
    ),
  ).annotate({
    description: "Sign-in or setup page for the value. Shown as a button.",
  }),
  placeholder: Schema.optional(TrimmedNonEmptyString),
  delivery: Schema.optional(Schema.Literals(["secretRef", "file"])).annotate({
    description: "secretRef (default) for a T3 tool; file for a command.",
  }),
  fields: Schema.optional(RequestSecretFields).annotate({
    description:
      'Values only the user has, in one card, e.g. email + password, with delivery "file". Returns `files` by name.',
  }),
  value: Schema.optional(PastedSecretValue).annotate({
    description: "Pasted in this thread; no card.",
  }),
  /** Default 10 minutes. */
  timeoutMs: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 60 * 60 * 1_000 })),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId).annotate({
    description: "Retry key.",
  }),
});
export type OrchestratorMcpRequestSecretInput = typeof OrchestratorMcpRequestSecretInput.Type;

export const OrchestratorMcpRequestSecretResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("saved"),
    secretRef: SecretRef.annotate({
      description: "One-use. Pass to a tool that accepts a secretRef. You never see the value.",
    }),
  }),
  Schema.Struct({
    status: Schema.Literal("saved").annotate({ description: "file holds the value." }),
    file: Schema.String.annotate({
      description:
        "Owner-only file with the value. Read it inside commands and never print it. Deleted after 24 hours.",
    }),
  }),
  Schema.Struct({
    status: Schema.Literal("saved"),
    files: Schema.Record(Schema.String, Schema.String).annotate({
      description: "One file per field name, used like `file`.",
    }),
  }),
  Schema.Struct({
    status: Schema.Literals(["declined", "cancelled", "timed_out"]).annotate({
      description:
        "declined: user chose not to; don't ask again. cancelled: ended with the run. timed_out: no answer in time. After cancelled or timed_out, ask again with a new `clientRequestId` only if still needed.",
    }),
    note: Schema.optional(Schema.String).annotate({ description: "What to do next." }),
  }),
]);
export type OrchestratorMcpRequestSecretResult = typeof OrchestratorMcpRequestSecretResult.Type;

export const OrchestratorMcpEnvironmentLinkInput = Schema.Struct({
  environmentId: Schema.optional(EnvironmentId).annotate({
    description:
      "The machine, when known, e.g. from a mentioned machine. Otherwise the user picks it in the card.",
  }),
  url: Schema.optional(TrimmedNonEmptyString).annotate({
    description:
      "Only an address the user gave: https, Tailscale, LAN or loopback. Never guess one.",
  }),
  hint: Schema.optional(TrimmedNonEmptyString).annotate({
    description: 'The user\'s words for the machine, e.g. "vps". Preselects it in the card.',
  }),
  reason: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "One sentence for the card.",
  }),
  requestedAccess: Schema.optional(AuthMcpClientAccess).annotate({
    description: "Suggested access. The user picks; default approval-required.",
  }),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpEnvironmentLinkInput = typeof OrchestratorMcpEnvironmentLinkInput.Type;

export const OrchestratorMcpEnvironmentLinkResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("pending").annotate({
      description:
        "The card is waiting for the user. Their answer arrives as a message in this thread.",
    }),
    turnItemId: TurnItemId,
  }),
  Schema.Struct({
    status: Schema.Literal("linked"),
    environmentId: EnvironmentId.annotate({
      description: "Pass it as environmentId to act there; t3_environment_links lists it.",
    }),
    label: Schema.String,
    access: AuthMcpClientAccess.annotate({ description: "The access the user chose." }),
  }),
  Schema.Struct({
    status: Schema.Literals(["declined", "cancelled"]).annotate({
      description:
        "declined: the user chose not to. cancelled: the card closed unanswered, when the thread was stopped or archived.",
    }),
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    message: Schema.String.annotate({
      description: "Why the other environment refused the link, as the user saw it.",
    }),
  }),
]);
export type OrchestratorMcpEnvironmentLinkResult = typeof OrchestratorMcpEnvironmentLinkResult.Type;

export const OrchestratorMcpEnvironmentUnlinkInput = Schema.Struct({
  environmentId: EnvironmentId.annotate({
    description: "The linked environment to forget, from t3_environment_links.",
  }),
});
export type OrchestratorMcpEnvironmentUnlinkInput =
  typeof OrchestratorMcpEnvironmentUnlinkInput.Type;

export const OrchestratorMcpEnvironmentUnlinkResult = Schema.Struct({
  environmentId: EnvironmentId,
  removed: Schema.Boolean,
  endedThere: Schema.Boolean,
});
export type OrchestratorMcpEnvironmentUnlinkResult =
  typeof OrchestratorMcpEnvironmentUnlinkResult.Type;

export const OrchestratorMcpDeleteScheduledTaskInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  scheduledTaskId: ScheduledTaskId,
});
export type OrchestratorMcpDeleteScheduledTaskInput =
  typeof OrchestratorMcpDeleteScheduledTaskInput.Type;

export const OrchestratorMcpDeleteScheduledTaskResult = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  deleted: Schema.Boolean,
});
export type OrchestratorMcpDeleteScheduledTaskResult =
  typeof OrchestratorMcpDeleteScheduledTaskResult.Type;

export class OrchestratorMcpFailure extends Schema.TaggedError<OrchestratorMcpFailure>()(
  "OrchestratorMcpFailure",
  {
    code: Schema.Literals([
      "capability_denied",
      "parent_not_active",
      "provider_unavailable",
      "model_unavailable",
      "runtime_mode_escalation_denied",
      "interaction_mode_escalation_denied",
      "task_not_found",
      "task_not_cancellable",
      "thread_not_found",
      "run_not_found",
      "thread_not_sendable",
      "thread_not_interruptible",
      "invalid_request",
      "orchestration_error",
      "thread_credential_required",
      "target_required",
    ]),
    message: Schema.String,
  },
) {}
