import * as Struct from "effect/Struct";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { AuthMcpClientAccess } from "./auth.ts";
import { DelegatedTaskRole } from "./delegatedTaskRole.ts";
import {
  clampedPositiveInt,
  ContextTransferId,
  EnvironmentId,
  ForwardCompatibleOptional,
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  OrchestratorMcpEnvironmentTarget,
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
import { MemoryStarvation } from "./hostMemory.ts";
import { ServerProviderApiCredit } from "./provider.ts";
import { RepoCapExemption, ThreadIntent } from "./repoCap.ts";
import {
  RUN_CONDITION_FAILING_STREAK,
  ScheduledTaskCapExemption,
  ScheduledTaskChangedBy,
  ScheduledTaskDescription,
  ScheduledTaskGroupLabel,
  ScheduledTaskFailingCheck,
  ScheduledTaskRunSummary,
  ScheduledTaskNoWorkSkip,
  ScheduledTaskPromptFile,
  ScheduledTaskPromptFilePath,
  ScheduledTaskRecentRunCounts,
  ScheduledTaskDelegateProviders,
  ScheduledTaskMaxLiveRuns,
  ScheduledTaskRunCondition,
  ScheduledTaskRunConditionInput,
  ScheduledTaskRunStatus,
  ScheduledTaskProjectMachineOrder,
  ScheduledTaskSchedule,
  ScheduledTaskSharedCopy,
  ScheduledTaskSharedDeletion,
  ScheduledTaskUpsertSchedule,
} from "./scheduledTask.ts";
import { ScheduledTaskPlacement } from "./settingsPrimitives.ts";
import { ProviderInteractionMode, ProviderRequestKind, RuntimeMode } from "./providerPolicy.ts";
import {
  ProviderCreditGrant,
  ProviderCreditUse,
  ServerProviderResetKind,
  ServerProviderUsageScope,
} from "./providerUsageLimits.ts";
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
  DelegatedReviewNewPartReason,
  OrchestrationV2Actor,
  AutoRouteDecision,
  OrchestrationV2CreationSource,
  OrchestrationV2DelegatedFrom,
  OrchestrationV2LaunchedFrom,
  OrchestrationV2OpeningTurn,
  OrchestrationV2ReviewOutcome,
  OrchestrationV2ReviewSubject,
  DelegatedWorktreeCommit,
  OrchestrationV2ReviewVerdict,
  SpawnScopeKey,
  ThreadWork,
  ThreadSettledReason,
  OrchestrationV2RunStatus,
  OrchestrationV2TaskCommand,
  OrchestrationV2TurnItemStatus,
  ReviewAssignmentHandle,
} from "./orchestrationV2.ts";
import { ProviderWorkflowParticipation } from "./providerWorkflow.ts";
import {
  AutoRoutingConstraints,
  AutoRoutingDegradationReason,
  CanonicalModelSelection,
  ModelSelection,
} from "./modelSelection.ts";
import { SharedSettingVersion } from "./sharedSettings.ts";
import { ProviderOptionSelection, ProviderOptionSelectionValue } from "./model.ts";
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
  // A trimmed string advertises its encoded side, so its description goes there.
  .pipe(
    Schema.annotateEncoded({
      description: "Reuse it to retry the same call. A new call gets a new key.",
    }),
  );

// OpenCode 1.15 serializes nested MCP union objects as JSON strings; decode that form at the boundary.
const OrchestratorMcpScheduleFromJsonString = Schema.fromJsonString(ScheduledTaskUpsertSchedule);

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

const OrchestratorMcpModelTargetFields = {
  providerInstanceId: Schema.optional(
    ProviderInstanceId.pipe(
      Schema.annotateEncoded({
        description: "Provider instance id from `orchestrator_capabilities`.",
      }),
    ),
  ),
  driverKind: Schema.optional(
    ProviderDriverKind.pipe(
      Schema.annotateEncoded({
        description: "Prefer `providerInstanceId`.",
      }),
    ),
  ),
  model: Schema.optional(TrimmedNonEmptyString),
  options: Schema.optional(
    OrchestratorMcpTargetOptions.annotate({
      description:
        "Ids vary by provider; see `orchestrator_capabilities`. Given values override inherited. [] or {} clears.",
    }),
  ),
};

/** The provider and model a new thread runs on; it runs in this checkout. */
const OrchestratorMcpModelTarget = Schema.Struct(OrchestratorMcpModelTargetFields);
export type OrchestratorMcpModelTarget = typeof OrchestratorMcpModelTarget.Type;

/** A delegated task's provider and model, and the environment and project it runs in. */
export const OrchestratorMcpTarget = Schema.Struct({
  ...OrchestratorMcpModelTargetFields,
  environmentId: Schema.optional(
    EnvironmentId.pipe(
      Schema.annotateEncoded({
        description:
          "Linked environment to run in. Its delegated-role setting applies when no provider or model is named. Use `orchestrator_capabilities` with this `environmentId` for its catalog.",
      }),
    ),
  ),
  projectId: Schema.optional(
    ProjectId.pipe(
      Schema.annotateEncoded({
        description:
          "With `environmentId`: its project to run in. Default: the one with this project's repository. Without it, another project of this environment, only with `isolation: 'worktree'`: the child gets a new worktree of that project's repository.",
      }),
    ),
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

const OrchestratorMcpAuto = Schema.Boolean.annotate({
  description:
    "Omit to inherit. true uses destination Auto. Use target for a specific provider or model.",
});

export const OrchestratorMcpTaskRole = DelegatedTaskRole;
export type OrchestratorMcpTaskRole = DelegatedTaskRole;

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

export const ReviewMaterialRead = Schema.Struct({
  handle: ReviewAssignmentHandle,
  side: Schema.optionalKey(ReviewAssignmentHandle),
  path: Schema.optionalKey(
    Schema.String.check(
      Schema.isMaxLength(4096),
      Schema.makeFilter(
        (path) =>
          !path.startsWith("~") &&
          !/[:\\\p{Cc}]/u.test(path) &&
          path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
      ),
    ),
  ),
});
export type ReviewMaterialRead = typeof ReviewMaterialRead.Type;

const AssignmentIsolation = Schema.Struct({
  type: Schema.Literal("assignment"),
  handle: ReviewAssignmentHandle,
});

/** What a restricted reviewer's native session ran with, checked before its first prompt. */
export const ReviewSessionEvidence = Schema.Struct({
  assignmentHandle: ReviewAssignmentHandle,
  runId: RunId,
  providerInstanceId: ProviderInstanceId,
  driver: Schema.Literal("claudeAgent"),
  /** SHA-256 of the native account's identity, so the account is bound without disclosing it. */
  nativeAccount: Schema.String,
  model: Schema.String,
  effort: Schema.NullOr(Schema.String),
  effectiveTools: Schema.Array(Schema.String),
  mcpServers: Schema.Array(Schema.String),
  cwd: Schema.String,
  instructionDigest: Schema.String,
  promptDigest: Schema.String,
  verifiedBeforeInference: Schema.Literal(true),
});
export type ReviewSessionEvidence = typeof ReviewSessionEvidence.Type;

export const ReviewMaterialReceipt = Schema.Struct({
  runId: RunId,
  handle: ReviewAssignmentHandle,
  side: Schema.optionalKey(ReviewAssignmentHandle),
  path: Schema.optionalKey(Schema.String),
  byteLength: NonNegativeInt,
  sha256: Schema.String,
});
export type ReviewMaterialReceipt = typeof ReviewMaterialReceipt.Type;

const REVIEW_ASSIGNMENT_MAX_MATERIAL = 256;

export const OrchestratorMcpReviewAssignmentInput = Schema.Struct({
  action: Schema.Literals(["register", "revoke"]),
  handle: Schema.optional(ReviewAssignmentHandle).annotate({
    description: "Revoke only: the handle `register` returned.",
  }),
  material: Schema.optional(
    Schema.Array(
      Schema.Struct({
        side: ReviewMaterialRead.fields.side,
        path: ReviewMaterialRead.fields.path,
        file: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(REVIEW_ASSIGNMENT_MAX_MATERIAL)),
  ).annotate({
    description:
      "Register only. `file`: absolute path of a UTF-8 file, read once now. The reviewer reads it as `{handle, side, path}`.",
  }),
});
export type OrchestratorMcpReviewAssignmentInput = typeof OrchestratorMcpReviewAssignmentInput.Type;

export const OrchestratorMcpReviewAssignmentResult = Schema.Struct({
  handle: ReviewAssignmentHandle,
  /** What register snapshotted, to match against the receipts on `task_status`. */
  material: Schema.optional(
    Schema.Array(
      Schema.Struct({
        side: ReviewMaterialRead.fields.side,
        path: ReviewMaterialRead.fields.path,
        byteLength: NonNegativeInt,
        sha256: Schema.String,
      }),
    ),
  ),
  revoked: Schema.optional(Schema.Boolean),
});
export type OrchestratorMcpReviewAssignmentResult =
  typeof OrchestratorMcpReviewAssignmentResult.Type;

export const OrchestratorMcpDelegateTaskInput = Schema.Struct({
  ...ThreadWork.fields,
  task: OrchestratorMcpPrompt,
  // Some providers send the whole target object as JSON text.
  target: Schema.optional(
    Schema.Union([OrchestratorMcpTarget, Schema.fromJsonString(OrchestratorMcpTarget)]),
  ),
  title: Schema.optional(OrchestratorMcpTitle),
  role: Schema.optional(OrchestratorMcpTaskRole),
  reviewTarget: Schema.optional(
    Schema.Struct({
      path: TrimmedNonEmptyString.check(
        Schema.isMaxLength(4096),
        Schema.isPattern(/^[^\0\r\n\u2028\u2029]+$/),
      ),
      head: OrchestrationV2ReviewSubject.fields.head,
    }),
  ).annotate({
    description:
      "Role 'review' only, on this machine. When reviewing another checkout, pass its absolute path and full HEAD commit ID. Round checks and the verdict use that checkout. Shared isolation keeps the child's working directory.",
  }),
  // Annotate the optional: a description on the trimmed string never reaches the tool schema.
  newReviewPart: Schema.optional(DelegatedReviewNewPartReason).annotate({
    description:
      "Role 'review' only. One line on how the change was re-planned or split since its last review. Starts round 1 of a new part. Required after 3 review rounds in this chat.",
  }),
  workflowParticipation: Schema.optional(ProviderWorkflowParticipation).annotate({
    description:
      "First task declares participant and rounds. Later tasks use participant and declaredBy (first task ID). Targets are ordered fallbacks. Exclude the parent's own work.",
  }),
  auto: Schema.optional(OrchestratorMcpAuto),
  routing: Schema.optional(AutoRoutingConstraints).annotate({
    description:
      "Auto routing constraints (`capabilityTier`, `minTier`, `excludeVendorFamily`) when `auto: true` or inheriting Auto; ignored for explicit `target` pins.",
  }),
  isolation: Schema.optional(
    Schema.Union([Schema.Literals(["shared", "worktree"]), AssignmentIsolation]).annotate({
      description:
        "'shared' (default): parent checkout. 'worktree': new prepared checkout from the parent commit, for a separate checkout or PR per child. Uncommitted edits stay out. With `target.projectId` of another local project, or of another repository in a linked environment: a worktree of that repository from its default branch. Assignment isolation requires a provider that can verify all inputs before inference; `t3_review_assignment` registers its handle.",
    }),
  ),
  worktreeCommit: Schema.optional(DelegatedWorktreeCommit).annotate({
    description:
      "With isolation 'worktree': full lowercase commit SHA in the target project's repository. The destination fetches it if needed and refuses an unavailable SHA. For a pinned review, pass the SHA here instead of asking the reviewer to change HEAD.",
  }),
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
  scopeKey: Schema.optional(SpawnScopeKey).annotate({
    description:
      "Names the work, such as a work item id. While a task you started with this key is still running, you get that task back instead of a new one; once it ends, the key starts a new task.",
  }),
  runtimeMode: Schema.optional(
    OrchestratorMcpRuntimeMode.annotate({
      description:
        "Omit unless the user asks for a supervised child. Narrow modes pause for human approval, not read-only. Above yours is rejected.",
    }),
  ),
  interactionMode: Schema.optional(OrchestratorMcpInteractionMode),
  capExemption: Schema.optional(RepoCapExemption),
});
export type OrchestratorMcpDelegateTaskInput = typeof OrchestratorMcpDelegateTaskInput.Type;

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

const autoRouteEvidenceFields = [
  "version",
  "driver",
  "reason",
  "alternative",
  "alternativeResetsAt",
  "decidedAt",
  "observedAt",
  "resetsAt",
  "inventory",
  "effort",
  "poolScope",
  "poolMinutes",
  "onCredits",
  "protectedTurns",
  "comparisonUnavailable",
  "role",
] as const;
const OrchestratorMcpAutoRoute = Schema.Struct({
  ...Struct.pick(AutoRouteDecision.fields, autoRouteEvidenceFields),
  model: Schema.String,
});

// Advertise the receipt we send. Only drop unreadable evidence when decoding a peer's result.
const optionalAutoRoute = Schema.optional(OrchestratorMcpAutoRoute).pipe(
  Schema.catchDecoding(() => Effect.succeedNone),
);

/** Only publish dispatch evidence. The stored receipt also contains account identifiers and private model options. */
export function mcpAutoRouteEvidence(decision: AutoRouteDecision | undefined) {
  return decision
    ? {
        autoRoute: {
          ...Struct.pick(decision, autoRouteEvidenceFields),
          model: decision.selection.model,
        },
      }
    : {};
}

export const OrchestratorMcpDelegateTaskResult = Schema.Struct({
  autoRoute: optionalAutoRoute,
  taskId: NodeId,
  /** Null for a task that runs in a linked environment; see `remoteChild`. */
  childThreadId: Schema.NullOr(ThreadId),
  /** The linked environment and thread a remote task runs as. */
  remoteChild: Schema.optional(
    Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId, label: Schema.String }),
  ),
  link: Schema.optional(Schema.String),
  /** What a `t3_command_run` task runs, and where its output goes. */
  command: Schema.optional(OrchestrationV2TaskCommand),
  childRunId: Schema.NullOr(RunId),
  childNodeId: NodeId,
  status: OrchestratorMcpDelegatedTaskStatus.annotate({
    description:
      "starting means the child's provider has not started its turn yet, so no work has begun.",
  }),
  /** Why a queued task has not started; it starts by itself once the reason clears. */
  queuedReason: Schema.optional(Schema.String),
  workState: Schema.Literals(["working", "waiting_for_children", "result_available"]),
  hasPendingChildRuns: Schema.Boolean,
  latestTerminalRunId: Schema.NullOr(RunId),
  latestTerminalStatus: Schema.NullOr(OrchestratorMcpTerminalDelegatedTaskStatus),
  latestTerminalSummary: Schema.NullOr(Schema.String),
  latestTerminalResultContextTransferId: Schema.NullOr(ContextTransferId),
  providerInstanceId: ProviderInstanceId,
  model: Schema.NullOr(Schema.String),
  executedModel: Schema.optional(OrchestratorMcpExecutedModel),
  options: Schema.optional(Schema.Array(ProviderOptionSelection)),
  degradedReason: Schema.optional(AutoRoutingDegradationReason),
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
  existingForScopeKey: Schema.optional(Schema.Literal(true)).annotate({
    description: "This task was already running for your `scopeKey`; `task` was not sent to it.",
  }),
  /** A review task's round in its parent thread, such as "Review round 2 of 3 in this chat." */
  reviewRound: Schema.optional(Schema.String),
  /** Assignment isolation only: each run's verified session and every read the broker served. */
  reviewEvidence: Schema.optional(
    Schema.Struct({
      sessions: Schema.Array(ReviewSessionEvidence),
      receipts: Schema.Array(ReviewMaterialReceipt),
    }),
  ),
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

/** What cancelling a `t3_command_run` task did to its command. */
export const OrchestratorMcpCommandCleanup = Schema.Literals([
  "stopped",
  "pending",
  "never-started",
  "unproven",
]).annotate({
  description:
    "What this cancel did to a command task's processes: `stopped` (none is left), `pending` (stopping them takes longer; CodeShip keeps trying), `never-started` (cancelled before the command started, so it never ran; CodeShip still stops any process its launcher left) or `unproven` (CodeShip could not prove the process was this command's, so it stopped nothing and the command may still be running). Absent when the task is not a command or its command had already ended.",
});
export type OrchestratorMcpCommandCleanup = typeof OrchestratorMcpCommandCleanup.Type;

export const OrchestratorMcpTaskCancelResult = Schema.Struct({
  taskId: NodeId,
  status: Schema.Literals(["cancel_requested", "completed", "failed", "cancelled", "interrupted"]),
  cleanup: Schema.optional(OrchestratorMcpCommandCleanup),
});
export type OrchestratorMcpTaskCancelResult = typeof OrchestratorMcpTaskCancelResult.Type;

export const ORCHESTRATOR_MCP_COMMAND_DEFAULT_TIMEOUT_MINUTES = 60;
const ORCHESTRATOR_MCP_COMMAND_MAX_TIMEOUT_MINUTES = 720;

export const OrchestratorMcpRunCommandInput = Schema.Struct({
  command: TrimmedNonEmptyString.check(Schema.isMaxLength(32_000)),
  cwd: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(4_096)).pipe(
      Schema.annotateEncoded({
        description: "Absolute, or relative to this thread's checkout (the default).",
      }),
    ),
  ),
  label: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  timeoutMinutes: Schema.optional(
    Schema.Int.check(
      Schema.isBetween({ minimum: 1, maximum: ORCHESTRATOR_MCP_COMMAND_MAX_TIMEOUT_MINUTES }),
    ).annotate({
      description: `Default ${ORCHESTRATOR_MCP_COMMAND_DEFAULT_TIMEOUT_MINUTES}. The command is stopped after it.`,
    }),
  ),
  shell: Schema.optional(
    Schema.Literal("bash").annotate({
      description: "Runs the command, unchanged, in bash on every OS: Git Bash on Windows.",
    }),
  ),
  // A transport or agent retry is a new tool call, so only this key tells it from a second run.
  clientRequestId: OrchestratorMcpClientRequestId.pipe(
    Schema.annotateEncoded({
      description:
        "A retry of a call reuses it and gets the command that call started instead of running it again. A new command gets a new key.",
    }),
  ),
});
export type OrchestratorMcpRunCommandInput = typeof OrchestratorMcpRunCommandInput.Type;

export const ORCHESTRATOR_MCP_COMMAND_SHELLS = ["powershell", "bash", "zsh", "sh"] as const;

export const OrchestratorMcpRunCommandResult = Schema.Struct({
  taskId: NodeId,
  shell: Schema.Literals(ORCHESTRATOR_MCP_COMMAND_SHELLS).annotate({
    description: "The shell that runs the command.",
  }),
  logPath: Schema.String,
  timeoutMinutes: PositiveInt,
  next: OrchestratorMcpRunningTaskNext,
});
export type OrchestratorMcpRunCommandResult = typeof OrchestratorMcpRunCommandResult.Type;

export const OrchestratorMcpCommandRunStatus = Schema.Literals([
  "queued",
  "running",
  "exited",
  "timed_out",
  "lost",
  "stopped",
  "unstarted",
]);
export type OrchestratorMcpCommandRunStatus = typeof OrchestratorMcpCommandRunStatus.Type;

/** What the server itself recorded about one `t3_command_run` command, not what an agent said. */
export const OrchestratorMcpCommandReceipt = Schema.Struct({
  taskId: NodeId,
  label: Schema.NullOr(Schema.String),
  command: Schema.String,
  cwd: Schema.String,
  worktree: Schema.NullOr(Schema.String).annotate({
    description: "The git checkout `cwd` was in when the command started; null outside git.",
  }),
  head: Schema.NullOr(Schema.String).annotate({
    description: "The commit checked out there when the command started.",
  }),
  status: OrchestratorMcpCommandRunStatus,
  exitCode: Schema.NullOr(Schema.Int),
  startedAt: IsoDateTime,
  endedAt: Schema.NullOr(IsoDateTime),
  outputTailSha256: Schema.NullOr(Schema.String).annotate({
    description:
      "SHA-256 of the UTF-8 last output its end reported; null until that report. A quoted tail that hashes otherwise was changed.",
  }),
  cpuSeconds: Schema.NullOr(Schema.Number).annotate({
    description:
      "CPU seconds the command's cgroup used, last sampled while it ran or as it was stopped; null off Linux/systemd or when never sampled.",
  }),
  logPath: Schema.String,
});
export type OrchestratorMcpCommandReceipt = typeof OrchestratorMcpCommandReceipt.Type;

export const OrchestratorMcpCommandReceiptsInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: Schema.optional(ThreadId).annotate({ description: "Default: this thread." }),
  limit: Schema.optional(clampedPositiveInt(100)).annotate({
    description: "Newest first, 1 to 100. Default 20.",
  }),
});
export type OrchestratorMcpCommandReceiptsInput = typeof OrchestratorMcpCommandReceiptsInput.Type;

export const OrchestratorMcpCommandReceiptsResult = Schema.Struct({
  receipts: Schema.Array(OrchestratorMcpCommandReceipt),
});
export type OrchestratorMcpCommandReceiptsResult = typeof OrchestratorMcpCommandReceiptsResult.Type;

/** One completed review task, as the server recorded it. */
export const OrchestratorMcpReviewRecord = Schema.Struct({
  taskId: NodeId,
  threadId: ThreadId.annotate({ description: "The thread that asked for the review." }),
  reviewerThreadId: Schema.NullOr(ThreadId),
  /** The linked environment the reviewer's thread is in; absent for this one. */
  reviewerEnvironmentId: Schema.optional(EnvironmentId),
  head: Schema.String.annotate({
    description: "The commit the server created the reviewer's own checkout at.",
  }),
  base: Schema.NullOr(Schema.String).annotate({
    description: "Where head left the default branch.",
  }),
  tree: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  verdict: OrchestrationV2ReviewVerdict.annotate({
    description:
      "What the reviewer submitted; `unstated` if it submitted nothing, which approves nothing.",
  }),
  reviewer: OrchestrationV2ReviewOutcome.fields.reviewer,
  part: Schema.Int,
  round: Schema.Int,
  completedAt: IsoDateTime,
});
export type OrchestratorMcpReviewRecord = typeof OrchestratorMcpReviewRecord.Type;

export const OrchestratorMcpReviewRecordsInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  projectId: Schema.optional(ProjectId).annotate({ description: "Default: this project." }),
  branch: Schema.optional(TrimmedNonEmptyString),
  head: Schema.optional(TrimmedNonEmptyString).annotate({ description: "Full commit SHA." }),
  limit: Schema.optional(clampedPositiveInt(100)).annotate({
    description: "Newest first, 1 to 100. Default 20.",
  }),
});
export type OrchestratorMcpReviewRecordsInput = typeof OrchestratorMcpReviewRecordsInput.Type;

export const OrchestratorMcpReviewRecordsResult = Schema.Struct({
  records: Schema.Array(OrchestratorMcpReviewRecord),
});
export type OrchestratorMcpReviewRecordsResult = typeof OrchestratorMcpReviewRecordsResult.Type;

export const OrchestratorMcpThreadIntent = ThreadIntent.annotate({
  description:
    "Default implementation. Any other intent holds no repository slot, so it is not refused at the repo cap, and cannot land or run check:changed.",
});

export const OrchestratorMcpCreateThreadRequest = Schema.Struct({
  ...ThreadWork.fields,
  prompt: Schema.optional(OrchestratorMcpPrompt),
  title: Schema.optional(OrchestratorMcpTitle),
  target: Schema.optional(OrchestratorMcpModelTarget),
  auto: Schema.optional(OrchestratorMcpAuto),
  runtimeMode: Schema.optional(OrchestratorMcpRuntimeMode),
  interactionMode: Schema.optional(OrchestratorMcpInteractionMode),
  intent: Schema.optional(OrchestratorMcpThreadIntent),
});
export type OrchestratorMcpCreateThreadRequest = typeof OrchestratorMcpCreateThreadRequest.Type;

export const OrchestratorMcpCreateThreadsInput = Schema.Struct({
  ...ThreadWork.fields,
  threads: Schema.Array(OrchestratorMcpCreateThreadRequest).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(20),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  capExemption: Schema.optional(RepoCapExemption),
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
  ProjectId.pipe(
    Schema.annotateEncoded({
      description: "Project to use. Default: your thread's project. Required outside a thread.",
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
  archived: Schema.optional(Schema.Boolean),
  cursor: Schema.optional(NonNegativeInt),
  limit: Schema.optional(clampedPositiveInt(100)),
  fields: Schema.optional(Schema.Literals(["compact", "full"])),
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
  ...ThreadWork.fields,
  threadId: ThreadId,
  title: Schema.String,
  link: Schema.optional(Schema.String),
  status: OrchestratorMcpThreadStatus,
  model: Schema.String,
  pullRequestCount: Schema.optional(NonNegativeInt),
  openPullRequestCount: Schema.optional(NonNegativeInt),
  /** Absent from linked environments that predate it. */
  pinned: Schema.optional(Schema.Boolean),
  blockedOnThreadWait: Schema.optional(Schema.Boolean),
  pendingBackgroundTasks: Schema.optional(Schema.Array(OrchestratorMcpThreadBackgroundTask)),
  delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
  updatedAt: IsoDateTime,
  parentThreadId: Schema.NullOr(ThreadId),
  /** The chat whose agent launched this one, only when one did. */
  launchedFrom: Schema.optional(OrchestrationV2LaunchedFrom),
  /** The sidebar folder, only when the thread is in one. */
  folder: Schema.optional(Schema.String),
  /** With `allProjects` or `fields: "full"`. */
  projectId: Schema.optional(ProjectId),
  // The rest comes with `fields: "full"`.
  createdBy: Schema.optional(OrchestrationV2Actor),
  creationSource: Schema.optional(OrchestrationV2CreationSource),
  latestRunId: Schema.optional(Schema.NullOr(RunId)),
  providerInstanceId: Schema.optional(ProviderInstanceId),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  linkedPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
  pullRequests: Schema.optional(Schema.Array(OrchestratorMcpThreadPullRequest)),
  /** Queued messages are held: nothing starts them until `t3_queue` `resume`. */
  queueHeld: Schema.optional(Schema.Boolean),
  settled: Schema.optional(Schema.Boolean),
  settledAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  settledReason: Schema.optional(Schema.NullOr(ThreadSettledReason)),
  snoozed: Schema.optional(Schema.Boolean),
  snoozedUntil: Schema.optional(Schema.NullOr(IsoDateTime)),
  relationshipToParent: Schema.optional(Schema.NullOr(Schema.Literals(["fork", "subagent"]))),
  itemCount: Schema.optional(NonNegativeInt),
  createdAt: Schema.optional(IsoDateTime),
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
  threadId: ThreadId,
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
  ...ThreadWork.fields,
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
  /** The linked environment's thread that delegated this one; absent otherwise. */
  delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
  /** The chat whose agent launched this one, only when one did. */
  launchedFrom: Schema.optional(OrchestrationV2LaunchedFrom),
  runCount: NonNegativeInt,
  itemCount: NonNegativeInt,
  pendingRequestCount: NonNegativeInt,
  archived: Schema.Boolean,
  settled: Schema.Boolean,
  settledAt: Schema.NullOr(IsoDateTime),
  /** Why it settled; null while active or when settled before reasons were recorded. Optional so older linked environments' replies decode. */
  settledReason: Schema.optional(Schema.NullOr(ThreadSettledReason)),
  snoozed: Schema.Boolean,
  snoozedUntil: Schema.NullOr(IsoDateTime),
  /** Absent from linked environments that predate it. */
  pinned: Schema.optional(Schema.Boolean),
  /** Absent from linked environments that predate it. */
  blockedOnThreadWait: Schema.optional(Schema.Boolean),
  /** Absent from linked environments that predate it. */
  pendingBackgroundTasks: Schema.optional(Schema.Array(OrchestratorMcpThreadBackgroundTask)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestratorMcpThreadDetail = typeof OrchestratorMcpThreadDetail.Type;

export const OrchestratorMcpThreadRun = Schema.Struct({
  autoRoute: optionalAutoRoute,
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
  recentRuns: Schema.optional(Schema.Array(OrchestratorMcpThreadRun)),
  items: Schema.Array(OrchestratorMcpThreadTimelineItem),
  nextPosition: Schema.NullOr(NonNegativeInt),
  hasMore: Schema.Boolean,
  /** null when nothing is older than the page. Missing from peers that only read forward. */
  earlierPosition: Schema.optional(Schema.NullOr(NonNegativeInt)),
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
  continuationOfRunId: Schema.optional(
    RunId.pipe(
      Schema.annotateEncoded({
        description:
          "To resume a stopped run (the thread's latest, stopped on a usage limit, a network error or an interrupt), or with mode 'restart' to recover it while it still runs.",
      }),
    ),
  ),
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
  /** Why a queued send has not started: its repository is at the concurrency cap. It starts by itself when a slot frees. */
  queuedReason: Schema.optional(Schema.String),
});
export type OrchestratorMcpThreadSendResult = typeof OrchestratorMcpThreadSendResult.Type;

export const OrchestratorMcpThreadWaitInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: ThreadId,
  runId: Schema.optional(RunId),
  timeoutMs: Schema.optional(Schema.Finite),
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
  /**
   * A linked delegation's completed run asked for output that answered in the thread's one turn,
   * with the digest of that instruction for the delegating side to check against what it sent.
   */
  openingTurn: Schema.optional(
    Schema.Struct({ ...OrchestrationV2OpeningTurn.fields, instructionSha256: Schema.String }),
  ),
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

export const OrchestratorMcpCapabilitiesInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  search: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(200)).pipe(
      Schema.annotateEncoded({
        description: "Match model ids and labels. Replaces the short list.",
      }),
    ),
  ),
  usage: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Add available usage for enabled provider accounts: meters, credits, banked resets. Reads one older than 10 minutes again.",
    }),
  ),
});
export type OrchestratorMcpCapabilitiesInput = typeof OrchestratorMcpCapabilitiesInput.Type;

export const OrchestratorMcpUsageMeter = Schema.Struct({
  /** The provider's id, with legacy aliases for Claude and Codex session and weekly meters. */
  id: Schema.String,
  /** The provider's id when `id` is a legacy alias. */
  nativeId: Schema.optional(Schema.String),
  /** The model or family the provider named, if given. */
  model: Schema.NullOr(Schema.String),
  scope: Schema.optional(ServerProviderUsageScope),
  observedAt: Schema.optional(IsoDateTime),
  /** Current headroom, or null when the reading is stale or its window reset. */
  remainingPercent: Schema.optional(Schema.NullOr(Schema.Number)),
  timeToResetMs: Schema.optional(Schema.NullOr(Schema.Number)),
  usedPercent: Schema.Number,
  windowMinutes: Schema.NullOr(Schema.Number),
  resetsAt: Schema.NullOr(Schema.String),
  /** A rate limit the reset rule counts; false for a spending cap, such as a monthly credit or spend limit. */
  rateLimit: Schema.Boolean,
});
export type OrchestratorMcpUsageMeter = typeof OrchestratorMcpUsageMeter.Type;

export const OrchestratorMcpResetRunReason = Schema.Literals(["plan-available", "usage-allowed"]);
export type OrchestratorMcpResetRunReason = typeof OrchestratorMcpResetRunReason.Type;

export const OrchestratorMcpResetWaitReason = Schema.Literals([
  "unmeasured",
  "unknown-plan-reset",
  "stale-reading",
  "plan-resets-soon",
  "no-reset",
]);
export type OrchestratorMcpResetWaitReason = typeof OrchestratorMcpResetWaitReason.Type;

/** `reset-too-far`: the plan reset was past the wait. `reset-expiring`: the reset would lapse unused. */
export const OrchestratorMcpResetClaimReason = Schema.Literals(["reset-too-far", "reset-expiring"]);
export type OrchestratorMcpResetClaimReason = typeof OrchestratorMcpResetClaimReason.Type;

const OrchestratorMcpResetDecisionLimit = {
  /** Null for the account's own limits, always the first entry; else the model a scoped meter limits. */
  model: Schema.NullOr(Schema.String),
};

/** What the reset rule calls for on one of an account's limits. */
export const OrchestratorMcpResetDecision = Schema.Union([
  Schema.Struct({
    ...OrchestratorMcpResetDecisionLimit,
    action: Schema.Literal("run"),
    reason: OrchestratorMcpResetRunReason,
    until: Schema.Null,
  }),
  Schema.Struct({
    ...OrchestratorMcpResetDecisionLimit,
    action: Schema.Literal("wait"),
    reason: OrchestratorMcpResetWaitReason,
    /** The plan reset the limit waits for; null when it is unknown. */
    until: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    ...OrchestratorMcpResetDecisionLimit,
    action: Schema.Literal("claim"),
    reason: OrchestratorMcpResetClaimReason,
    /** The plan reset the claim clears. */
    until: Schema.String,
    /** The reset the claim spends. */
    kind: ServerProviderResetKind,
  }),
]);
export type OrchestratorMcpResetDecision = typeof OrchestratorMcpResetDecision.Type;

export const OrchestratorMcpBankedReset = Schema.Struct({
  status: Schema.NullOr(Schema.String),
  grantedAt: Schema.NullOr(Schema.String),
  expiresAt: Schema.NullOr(Schema.String),
  program: Schema.String,
  /** What the reset clears; null when the provider's answer named no kind. */
  kind: Schema.NullOr(ServerProviderResetKind),
  /** Why `kind` is null: `total_only` when Claude named only a total over its grants. */
  kindUnknownReason: Schema.optional(Schema.Literals(["total_only"])),
  resetsLeft: Schema.optional(Schema.Number),
  usableNow: Schema.optional(Schema.Boolean),
  requiresLimit: Schema.optional(Schema.Boolean),
  paused: Schema.optional(Schema.Boolean),
});
export type OrchestratorMcpBankedReset = typeof OrchestratorMcpBankedReset.Type;

/** Why an account's usage, or its banked resets, could not be read. */
export const OrchestratorMcpUsageError = Schema.Literals([
  "signed_out",
  "unsupported",
  "not_read",
  "read_failed",
  /** The provider's terminal showed a screen this server does not know, so nothing was guessed. */
  "unrecognized_screen",
  /** Claude answered that resets wait while the account runs at lower priority, before reading any. */
  "low_priority",
]);
export type OrchestratorMcpUsageError = typeof OrchestratorMcpUsageError.Type;

/** What a claim of a banked reset came to; `failed` is tried again after 15 minutes. */
export const OrchestratorMcpRedemptionOutcome = Schema.Literals([
  "reset",
  "already_used",
  "not_limited",
  "no_reset",
  "failed",
]);
export type OrchestratorMcpRedemptionOutcome = typeof OrchestratorMcpRedemptionOutcome.Type;

export const OrchestratorMcpLastRedemption = Schema.Struct({
  at: Schema.String,
  outcome: OrchestratorMcpRedemptionOutcome,
  kind: ServerProviderResetKind,
  reason: OrchestratorMcpResetClaimReason,
});
export type OrchestratorMcpLastRedemption = typeof OrchestratorMcpLastRedemption.Type;

export const OrchestratorMcpProviderUsage = Schema.Struct({
  billingKind: Schema.optional(Schema.Literals(["plan", "payPerUse"])),
  payPerUse: Schema.optional(ServerProviderApiCredit),
  /** The same on every machine for one provider account; never the account id itself. */
  accountKey: Schema.NullOr(Schema.String),
  plan: Schema.NullOr(Schema.String),
  measuredAt: Schema.String,
  meters: Schema.Array(OrchestratorMcpUsageMeter),
  credits: Schema.NullOr(
    Schema.Struct({
      balance: Schema.NullOr(Schema.String),
      unlimited: Schema.Boolean,
      currency: Schema.optional(Schema.String),
    }),
  ),
  bankedResets: Schema.NullOr(
    Schema.Struct({
      available: Schema.Number,
      resets: Schema.Array(OrchestratorMcpBankedReset),
    }),
  ),
  bankedResetsError: Schema.optional(OrchestratorMcpUsageError),
  /** Claude only: which reset programs the account's flags turn on. */
  resetPrograms: Schema.optional(
    Schema.Struct({
      granted: Schema.Boolean,
      weeklySession: Schema.Boolean,
      weeklySessionAvailableAt: Schema.NullOr(Schema.String),
    }),
  ),
  /**
   * False while the account is usageLimited, or its provider says its plan may not run (Codex)
   * and it is not spending prepaid credits the user turned on.
   */
  usageAllowed: Schema.Boolean,
  /**
   * The reset rule's decision for each limit on this reading, now and with `maxWaitHours`: the
   * account's own, then each model-scoped meter at 100%. The server claims the first claim only
   * while `redeemUsageResets` is on, and only for a signed-in account with an `accountKey`.
   */
  resetDecisions: Schema.Array(OrchestratorMcpResetDecision),
  /** The last banked reset this server claimed for the account; null when it has claimed none. */
  lastRedemption: Schema.NullOr(OrchestratorMcpLastRedemption),
});
export type OrchestratorMcpProviderUsage = typeof OrchestratorMcpProviderUsage.Type;

export const OrchestratorMcpModelOption = Schema.Struct({
  id: Schema.String,
  values: Schema.Array(ProviderOptionSelectionValue),
  default: Schema.optional(ProviderOptionSelectionValue),
  /** `reasoning` is the model's effort control, whatever its id; `mode` is the agent's own session mode. */
  role: Schema.optional(Schema.Literals(["reasoning", "mode"])),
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
      usageLimited: Schema.optional(Schema.Literal(true)),
    }),
  ),
  /** Models left out of `models`: unlisted visible models, or matches past the cap with `search`. */
  omittedModels: Schema.optional(NonNegativeInt),
  runtimeModes: Schema.optional(Schema.Array(RuntimeMode)),
  canRunChildTask: Schema.Boolean,
  canRunCrossProviderChildTask: Schema.Boolean,
  constraints: Schema.Array(Schema.String),
  limitedUntil: Schema.optional(
    Schema.String.annotate({
      description: "Provider reset or T3 hold end (ISO time). Pick another account.",
    }),
  ),
  limitedUntilEstimated: Schema.optional(
    Schema.Literal(true).annotate({
      description:
        "limitedUntil is T3's guess, not a reset the provider reported. The account may run sooner, and ChatGPT's connected-app cap is tried again hourly.",
    }),
  ),
  usageLimited: Schema.optional(
    Schema.Literal(true).annotate({
      description: "Usage-limited until limitedUntil (provider reset or T3 hold).",
    }),
  ),
  prepaidCredits: Schema.optional(
    ProviderCreditUse.annotate({
      description:
        "Codex prepaid credits, for work this thread starts or delegates. spending: plan usage is used up and new work runs on the credits the user allowed. standby: allowed, unused while the plan has room. not_enabled: the user has not allowed spending them, so a used-up plan holds the account; only the user allows it (Settings > Providers > Spend prepaid credits). out_of_scope: allowed only for other threads and their delegates. cap_reached: the account has spent the credits the user allowed. used_up: the balance or monthly credit limit is spent.",
    }),
  ),
  prepaidCreditGrant: Schema.optional(
    ProviderCreditGrant.annotate({
      description:
        "What the user allowed this Codex account to spend of its prepaid credits: capCredits, spentCredits counted since then, remainingCredits, and threadIds, the threads whose work and delegates may spend them (absent: any thread). Running turns can pass the cap a little.",
    }),
  ),
  /** With `usage`, for an enabled Claude or Codex account; null when `usageError` says why. */
  usage: Schema.optional(Schema.NullOr(OrchestratorMcpProviderUsage)),
  usageError: Schema.optional(OrchestratorMcpUsageError),
});
export type OrchestratorMcpProviderCapability = typeof OrchestratorMcpProviderCapability.Type;

export const OrchestratorMcpEnvironmentLink = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  /** Whether it answered just now. An expired link must be linked again there. */
  status: Schema.Literals(["reachable", "unreachable", "expired", "rejected"]),
  /** The most the linked environment lets this one's agents do there. */
  access: AuthMcpClientAccess,
  expiresAt: IsoDateTime,
  lastError: Schema.NullOr(Schema.String),
  /** The version it runs answered in a way this one cannot read, and which side to update. */
  versionWarning: Schema.optionalKey(Schema.String),
});
export type OrchestratorMcpEnvironmentLink = typeof OrchestratorMcpEnvironmentLink.Type;

export const OrchestratorMcpEnvironmentLinksResult = Schema.Struct({
  environmentId: EnvironmentId,
  links: Schema.Array(OrchestratorMcpEnvironmentLink),
  /** What to do when the machine the user means is not among `links`. */
  notListed: Schema.String,
  /** Linking is for agents only: it does not put a machine in the app's machine list. */
  appList: Schema.String,
});
export type OrchestratorMcpEnvironmentLinksResult =
  typeof OrchestratorMcpEnvironmentLinksResult.Type;

export const OrchestratorMcpImplementationSlotHolder = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  reason: Schema.String,
  worktreePath: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  landingUnitHead: Schema.optional(ThreadId),
});
export type OrchestratorMcpImplementationSlotHolder =
  typeof OrchestratorMcpImplementationSlotHolder.Type;

export const OrchestratorMcpMachineCapacity = Schema.Struct({
  bootId: Schema.optionalKey(TrimmedNonEmptyString),
  loadAverage1m: Schema.Finite,
  cpuCores: NonNegativeInt,
  loadPerCore: Schema.Finite,
  activeThreads: NonNegativeInt,
  activeLandingCommands: NonNegativeInt,
  checkSlots: NonNegativeInt,
  freeCheckSlots: NonNegativeInt,
  availableMemoryBytes: Schema.NullOr(Schema.Finite),
  totalMemoryBytes: Schema.NullOr(Schema.Finite),
  memoryShort: Schema.Boolean,
  implementationBudget: Schema.optional(
    Schema.Struct({
      totalMemoryBytes: NonNegativeInt,
      cores: NonNegativeInt,
      memorySeats: NonNegativeInt,
      cpuSeats: NonNegativeInt,
      override: Schema.NullOr(NonNegativeInt),
      limit: NonNegativeInt,
    }),
  ),
  lastObservedFleetSeats: Schema.optional(NonNegativeInt),
  /** Last known slots on silent peers, by repository key. Excluded from active counts. */
  parkedImplementationSlots: Schema.optional(
    Schema.Array(
      Schema.Struct({
        environmentId: EnvironmentId,
        label: Schema.String,
        repoKey: Schema.String,
        count: PositiveInt,
        threadIds: Schema.Array(ThreadId),
        lastAnswerAgeMs: NonNegativeInt,
      }),
    ),
  ),
  /** The newest implementation admission decisions, oldest first: why a start was admitted or held. JSON only: MCP cannot encode `undefined` (AB#10678). */
  recentAdmissionDecisions: Schema.optional(
    Schema.Array(Schema.Record(Schema.String, Schema.Json)),
  ),
  occupiedImplementationSeats: Schema.optional(NonNegativeInt),
  finishedChangesByRepo: Schema.optional(Schema.Record(Schema.String, NonNegativeInt)),
  activeImplementationThreadsByRepo: Schema.optional(Schema.Record(Schema.String, NonNegativeInt)),
  implementationSlotHoldersByRepo: Schema.optional(
    Schema.Record(Schema.String, Schema.Array(OrchestratorMcpImplementationSlotHolder)),
  ),
  /** The implementation cap this machine applies per repository key, alias keys included. */
  repoImplementationCapByRepo: Schema.optional(Schema.Record(Schema.String, PositiveInt)),
  /** This machine's latest tuned-cap decision per repository key, so linked machines catch up to it. */
  repoCapDecisionByRepo: Schema.optional(
    Schema.Record(Schema.String, Schema.Struct({ cap: PositiveInt, decidedDate: Schema.String })),
  ),
  /** A failed read must stay distinct from a repository with no landings here. */
  unavailableLandingWaitRepos: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Yesterday's (UTC) local landing-turn waits per repository key as threshold counts, which pool exactly across machines. */
  landingWaitForTurnByRepo: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        date: Schema.String,
        count: NonNegativeInt,
        below2Min: NonNegativeInt,
        below10Min: NonNegativeInt,
        atMost30Min: NonNegativeInt,
        atMost60Min: NonNegativeInt,
      }),
    ),
  ),
});
export type OrchestratorMcpMachineCapacity = typeof OrchestratorMcpMachineCapacity.Type;

export const OrchestratorMcpCapabilitiesResult = Schema.Struct({
  parentThreadId: Schema.NullOr(ThreadId),
  inheritedProviderInstanceId: Schema.NullOr(ProviderInstanceId),
  inheritedModel: Schema.NullOr(Schema.String),
  inheritedOptions: Schema.optional(Schema.Array(ProviderOptionSelection)),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  /** The search this listing was narrowed by: a router choosing among all models must call again without one. */
  search: Schema.optional(Schema.String),
  providers: Schema.Array(OrchestratorMcpProviderCapability),
  /** With `usage`: the hours this server waits for a plan reset before it claims a banked one. */
  maxWaitHours: Schema.optional(Schema.Number),
  /** With `usage`: whether this server claims banked resets by itself. */
  redeemUsageResets: Schema.optional(Schema.Boolean),
  capacity: Schema.optional(OrchestratorMcpMachineCapacity),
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

const scheduledTaskRunConditionField = {
  runCondition: Schema.optional(Schema.NullOr(ScheduledTaskRunConditionInput)).annotate({
    description:
      "Command run before each scheduled occurrence, in the project folder, no shell: exit 0 starts the chat, 10 skips it and records the last output line or its JSON `reason`, anything else starts the chat. `~/` is the home folder. Run now ignores it. Needs full access. Null clears.",
  }),
};

const scheduledTaskPromptFileField = {
  promptFile: Schema.optional(Schema.NullOr(ScheduledTaskPromptFilePath)).annotate({
    description:
      "Instead of `prompt`: a file in the project's git repository, path from its root. Each run reads it from the remote's default branch, so a push changes the next run. Null: back to `prompt`.",
  }),
};

const scheduledTaskMachineOrderField = {
  machineOrder: Schema.optional(Schema.Array(EnvironmentId).check(Schema.isMaxLength(50))).annotate(
    {
      description:
        "With oneMachine: the order the project's machines try all its one-machine tasks in, first first. This machine's id and t3_environment_links ids. Replaces it; omit to keep it.",
    },
  ),
  machineWitness: Schema.optional(Schema.NullOr(EnvironmentId)).annotate({
    description:
      "With oneMachine: an always-on machine in the machine order whose claim vote counts twice and breaks ties, so with up to three machines the project's one-machine tasks run while the others are off, also tasks that exclude it. Refused until every machine in the order runs a version with it. Null clears it; omit to keep it.",
  }),
};

const scheduledTaskModelFields = {
  fallbackModelSelections: Schema.optional(Schema.Array(CanonicalModelSelection)).annotate({
    description:
      "Ordered alternatives for new-thread runs whose primary provider is out of usage. Omit to keep the saved list; [] clears it.",
  }),
  modelSelection: Schema.optional(CanonicalModelSelection).annotate({
    description: "New threads only. quotaAwareAuto:true uses destination Auto.",
  }),
  followsDefaultModel: Schema.optional(Schema.Boolean).annotate({
    description:
      "Follow the task default. True unless modelSelection is given; cannot combine true with it.",
  }),
};

const OrchestratorMcpCatchUpMissedRun = Schema.Boolean.annotate({
  description:
    "fixed_time only. True: a run missed while the app was off runs once when it is back, if nearer than the next run. Default true; omit to keep.",
});

const OrchestratorMcpDelegateProviders = ScheduledTaskDelegateProviders.annotate({
  description:
    'Drivers it hands work to with delegate_task, e.g. ["codex"]. A scheduled run is skipped while all accounts of one are out of usage.',
});

const OrchestratorMcpMaxLiveRuns = ScheduledTaskMaxLiveRuns.annotate({
  description:
    "New-thread repeating task: its runs that may work at once, delegated tasks included; a scheduled run is skipped at the limit. Default 1; omit to keep.",
});

export const OrchestratorMcpScheduleTaskInput = Schema.Struct({
  ...scheduledTaskModelFields,
  environmentId: OrchestratorMcpEnvironmentTarget,
  projectId: OrchestratorMcpProjectTarget,
  prompt: Schema.optional(OrchestratorMcpPrompt),
  ...scheduledTaskPromptFileField,
  schedule: OrchestratorMcpSchedule,
  title: Schema.optional(OrchestratorMcpTitle),
  description: Schema.optional(Schema.NullOr(ScheduledTaskDescription)).annotate({
    description: "Plain-language summary shown on the Scheduled tasks page. Null clears it.",
  }),
  enabled: Schema.optional(Schema.Boolean.annotate({ description: "Default true." })),
  bindToCurrentThread: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Post here, else new thread per run. Unset: true in own project, else false; updates keep it.",
    }),
  ),
  freshSession: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Runs share one thread but each starts a fresh session. Unbound: the first run makes the thread.",
    }),
  ),
  shared: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "True: same task on each of the user's machines, each running it. New thread per run; no webhook.",
    }),
  ),
  oneMachine: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "With shared: each run happens on one machine, the first available in the project's machine order.",
    }),
  ),
  excludedMachines: Schema.optional(
    Schema.Array(EnvironmentId).check(Schema.isMaxLength(50)),
  ).annotate({
    description:
      "With shared: machines (t3_environment_links ids) that keep no copy. Replaces the list; omit to keep it.",
  }),
  ...scheduledTaskMachineOrderField,
  placement: Schema.optional(ScheduledTaskPlacement).annotate({
    description:
      "Where it goes in the thread list: none (hidden), chat (runs as normal chats), pinned (a task row). Omit to keep the current one, or for new tasks the user's default.",
  }),
  ...scheduledTaskRunConditionField,
  catchUpMissedRun: Schema.optional(OrchestratorMcpCatchUpMissedRun),
  group: Schema.optional(Schema.NullOr(ScheduledTaskGroupLabel)).annotate({
    description:
      'Group label, e.g. "Machine care". The user\'s task list sorts the task under it, and the chats it starts go in a sidebar folder with that name. Reuse an existing label (list_scheduled_tasks). Null clears; omit to keep.',
  }),
  delegateProviders: Schema.optional(OrchestratorMcpDelegateProviders),
  maxLiveRuns: Schema.optional(OrchestratorMcpMaxLiveRuns),
  capExemption: Schema.optional(Schema.NullOr(ScheduledTaskCapExemption)),
  routingConstraints: Schema.optional(Schema.NullOr(AutoRoutingConstraints)).annotate({
    description:
      "Auto routing constraints (`capabilityTier`, `minTier`, `excludeVendorFamily`) when running in Auto mode; ignored for explicit non-Auto model pins. Null clears; omit to keep.",
  }),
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

/**
 * When an occurrence of a scheduled task was due. Peers match runs to occurrences by it, so a late
 * run of one is never taken for the next. A fixed-time task's has no offset: each machine reads it
 * in its own zone, where that fixed time comes due.
 */
export const OrchestratorMcpScheduledOccurrence = IsoDateTime.annotate({
  description: "When the occurrence was due. fixed_time: local time, no offset.",
});

export const OrchestratorMcpScheduledTask = Schema.Struct({
  modelSelection: Schema.optional(ModelSelection),
  fallbackModelSelections: Schema.optional(Schema.Array(ModelSelection)),
  followsDefaultModel: Schema.optional(Schema.Boolean),
  scheduledTaskId: ScheduledTaskId,
  title: Schema.String,
  description: Schema.optional(ScheduledTaskDescription),
  prompt: Schema.optional(Schema.String),
  promptFile: Schema.optional(ScheduledTaskPromptFile).annotate({
    description:
      "Each run reads its prompt from this file. `prompt` is the text this machine's `lastRead` found.",
  }),
  // Absent from servers that always sent the full prompt.
  promptPreview: Schema.optional(Schema.String),
  promptHash: Schema.optional(Schema.String),
  enabled: Schema.Boolean,
  projectId: ProjectId,
  boundThreadId: Schema.NullOr(ThreadId),
  // Absent from linked machines that predate fresh-session tasks.
  freshSession: Schema.optional(Schema.Boolean),
  schedule: ScheduledTaskSchedule,
  nextRunAt: Schema.NullOr(IsoDateTime),
  lastRunStatus: ScheduledTaskRunStatus,
  createdAt: Schema.optional(IsoDateTime),
  runSummary: Schema.optional(ScheduledTaskRunSummary),
  webhookUrl: Schema.optional(Schema.String).annotate({
    description:
      "Webhook bearer URL, returned only on task creation to callers allowed to run it. Lists and updates omit it; the user can copy it from Settings. Creation may omit it without T3 Connect remote access or run permission.",
  }),
  webhookSignature: Schema.optional(Schema.Literals(["none", "set"])),
  blockedByPolicy: Schema.optional(Schema.String).annotate({
    description: "Present when an administrator's policy stops this task from running.",
  }),
  placement: Schema.optional(ScheduledTaskPlacement),
  group: Schema.optional(Schema.String),
  shared: Schema.optional(Schema.Boolean),
  oneMachine: Schema.optional(Schema.Boolean),
  excludedMachines: Schema.optional(Schema.Array(EnvironmentId)),
  machineOrder: Schema.optional(Schema.Array(EnvironmentId)).annotate({
    description: "One-machine task: the project's machines, first to try first. Empty: none set.",
  }),
  machineWitness: Schema.optional(EnvironmentId).annotate({
    description: "One-machine task: the always-on machine whose claim vote counts twice.",
  }),
  definedOn: Schema.optional(EnvironmentId).annotate({
    description: "Shared task: the machine whose save is its current definition.",
  }),
  definedAt: Schema.optional(IsoDateTime).annotate({
    description: "Shared task: when that save happened.",
  }),
  changedBy: Schema.optional(ScheduledTaskChangedBy).annotate({
    description:
      "Who made the latest change: ui is a person in the app; mcp is an agent, with threadId the chat or run (on definedOn) or client. Absent: unknown.",
  }),
  runCondition: Schema.optional(ScheduledTaskRunCondition),
  checkingSince: Schema.optional(IsoDateTime).annotate({
    description: "Its run condition is running now, for occurrence `checkingFor`, since this time.",
  }),
  checkingFor: Schema.optional(OrchestratorMcpScheduledOccurrence),
  lastSkipped: Schema.optional(
    Schema.Struct({
      ...ScheduledTaskNoWorkSkip.fields,
      occurrence: Schema.optional(Schema.NullOr(OrchestratorMcpScheduledOccurrence)),
    }),
  ).annotate({
    description: "The last occurrence its run condition skipped for no work, and why.",
  }),
  failingCheck: Schema.optional(ScheduledTaskFailingCheck).annotate({
    description: `Its run condition failed on its last ${RUN_CONDITION_FAILING_STREAK} scheduled checks here, so each run started anyway: the latest answer.`,
  }),
  catchUpMissedRun: Schema.optional(Schema.Boolean).annotate({
    description: "fixed_time only: a run missed while the app was off runs once when it is back.",
  }),
  delegateProviders: Schema.optional(ScheduledTaskDelegateProviders),
  maxLiveRuns: Schema.optional(ScheduledTaskMaxLiveRuns),
  capExemption: Schema.optional(Schema.NullOr(ScheduledTaskCapExemption)),
  routingConstraints: Schema.optional(Schema.NullOr(AutoRoutingConstraints)),
  liveRuns: Schema.optional(NonNegativeInt).annotate({
    description:
      "New-thread repeating task: its runs here that still work, delegated tasks included.",
  }),
  lastRun: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        at: IsoDateTime,
        outcome: Schema.Literals(["working", "completed", "failed"]),
        stopped: Schema.optional(Schema.Literal(true)),
        occurrence: Schema.optional(Schema.NullOr(OrchestratorMcpScheduledOccurrence)),
        modelSelection: Schema.optional(ModelSelection),
        crossProviderFailover: Schema.optional(Schema.Literal("usageLimit")),
      }),
    ),
  ).annotate({
    description:
      "The last run here. working: its thread is still going. stopped: a user or agent stopped it on purpose. occurrence: null when run now or by a webhook.",
  }),
  runCounts: Schema.optional(ScheduledTaskRecentRunCounts).annotate({
    description:
      "list_scheduled_tasks only: occurrences here over the last 7 and 30 UTC days, today included.",
  }),
});
export type OrchestratorMcpScheduledTask = typeof OrchestratorMcpScheduledTask.Type;

export const OrchestratorMcpScheduleTaskResult = OrchestratorMcpScheduledTask;
export type OrchestratorMcpScheduleTaskResult = typeof OrchestratorMcpScheduleTaskResult.Type;

export const OrchestratorMcpListScheduledTasksInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  projectId: Schema.optional(
    ProjectId.pipe(
      Schema.annotateEncoded({
        description: "Default: your thread's project, or all outside a thread.",
      }),
    ),
  ),
  scheduledTaskId: Schema.optional(ScheduledTaskId),
  includePrompt: Schema.optional(Schema.Boolean),
});
export type OrchestratorMcpListScheduledTasksInput =
  typeof OrchestratorMcpListScheduledTasksInput.Type;

export const OrchestratorMcpListScheduledTasksResult = Schema.Struct({
  tasks: Schema.Array(OrchestratorMcpScheduledTask),
  /** The machine's `SCHEDULED_TASK_CLAIM_PROTOCOL`; absent from versions before it. */
  claimProtocol: Schema.optional(Schema.Int),
  /** Present while memory has refused every scheduled start on the machine for an hour. */
  memoryStarvation: ForwardCompatibleOptional(MemoryStarvation),
});
export type OrchestratorMcpListScheduledTasksResult =
  typeof OrchestratorMcpListScheduledTasksResult.Type;

/** A linked machine can check one shared schedule without receiving its prompt or run details. */
export const OrchestratorMcpSharedTaskActivityInput = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
});
export const OrchestratorMcpSharedTaskActivityResult = Schema.Struct({
  activity: Schema.NullOr(
    Schema.Struct({
      lastRunAt: Schema.NullOr(IsoDateTime),
      lastSkippedAt: Schema.NullOr(IsoDateTime),
      checkStartedAt: Schema.NullOr(IsoDateTime),
    }),
  ),
});
export type OrchestratorMcpSharedTaskActivityResult =
  typeof OrchestratorMcpSharedTaskActivityResult.Type;

/** For a linked machine: the shared tasks it may hold, so it can pull newer copies with no client open. */
export const OrchestratorMcpSharedScheduledTasksInput = Schema.Struct({
  forEnvironmentId: EnvironmentId,
  supportsDrainCapExemption: Schema.optional(Schema.Boolean),
});
export type OrchestratorMcpSharedScheduledTasksInput =
  typeof OrchestratorMcpSharedScheduledTasksInput.Type;

export const OrchestratorMcpSharedScheduledTasksResult = Schema.Struct({
  tasks: Schema.Array(ScheduledTaskSharedCopy),
  deletions: Schema.Array(ScheduledTaskSharedDeletion),
  projectMachineOrders: Schema.Array(ScheduledTaskProjectMachineOrder),
});
export type OrchestratorMcpSharedScheduledTasksResult =
  typeof OrchestratorMcpSharedScheduledTasksResult.Type;

/**
 * For a linked machine: records which machine holds one occurrence of a one-machine task, so a
 * machine that cannot reach the holder still learns of it from the others. `holder` takes the
 * occurrence when it is free or held by `replaces`; the caller may only take it for itself or hand
 * on what it holds.
 */
export const OrchestratorMcpClaimScheduledTaskOccurrenceInput = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  occurrence: OrchestratorMcpScheduledOccurrence,
  holder: EnvironmentId,
  replaces: Schema.NullOr(EnvironmentId),
});
export type OrchestratorMcpClaimScheduledTaskOccurrenceInput =
  typeof OrchestratorMcpClaimScheduledTaskOccurrenceInput.Type;

/** The machine that holds the occurrence after the call. */
export const OrchestratorMcpClaimScheduledTaskOccurrenceResult = Schema.Struct({
  holder: EnvironmentId,
});
export type OrchestratorMcpClaimScheduledTaskOccurrenceResult =
  typeof OrchestratorMcpClaimScheduledTaskOccurrenceResult.Type;

const FleetPauseId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80));

/**
 * `t3_fleet_pause`: pauses every scheduled task on the named machines until each confirms it,
 * however long one is offline. A paused machine starts nothing and its tasks stay as they are.
 * `pause` names the machines to pause (this one included) and those left out; `resume` ends it,
 * and due work then runs under the usual missed-run rules; `status` reads it.
 */
export const OrchestratorMcpFleetPauseInput = Schema.Struct({
  action: Schema.Literals(["pause", "resume", "status"]),
  environmentIds: Schema.optional(Schema.Array(EnvironmentId)).annotate({
    description: "pause only: machines to pause, this machine's own id included.",
  }),
  exemptEnvironmentIds: Schema.optional(Schema.Array(EnvironmentId)).annotate({
    description: "pause only: machines the pause leaves running. They are recorded, never touched.",
  }),
  reason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(300))),
});
export type OrchestratorMcpFleetPauseInput = typeof OrchestratorMcpFleetPauseInput.Type;

export const OrchestratorMcpFleetPauseHost = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  /** `pending` until the machine's own scheduler answered that it holds the pause. */
  state: Schema.Literals(["pending", "verified", "exempt"]),
  verifiedAt: Schema.NullOr(IsoDateTime),
  /**
   * Tasks that could start at the last answer, none while the machine holds the pause; null
   * before one. Older machines counted the tasks still on, which their pause turned off.
   */
  enabledTasks: Schema.NullOr(NonNegativeInt),
  checkedAt: Schema.NullOr(IsoDateTime),
  error: Schema.NullOr(Schema.String),
});
export type OrchestratorMcpFleetPauseHost = typeof OrchestratorMcpFleetPauseHost.Type;

export const OrchestratorMcpFleetPause = Schema.Struct({
  pauseId: FleetPauseId,
  requestedAt: IsoDateTime,
  reason: Schema.NullOr(Schema.String),
  resumedAt: Schema.NullOr(IsoDateTime),
  hosts: Schema.Array(OrchestratorMcpFleetPauseHost),
});
export type OrchestratorMcpFleetPause = typeof OrchestratorMcpFleetPause.Type;

/** The latest pause, or null when none was ever requested. */
export const OrchestratorMcpFleetPauseResult = Schema.Struct({
  pause: Schema.NullOr(OrchestratorMcpFleetPause),
});
export type OrchestratorMcpFleetPauseResult = typeof OrchestratorMcpFleetPauseResult.Type;

/** For a linked machine: the pauses it must hold or release, so it reconciles with no client open. */
export const OrchestratorMcpFleetPausesInput = Schema.Struct({ forEnvironmentId: EnvironmentId });
export type OrchestratorMcpFleetPausesInput = typeof OrchestratorMcpFleetPausesInput.Type;

export const OrchestratorMcpFleetPausesResult = Schema.Struct({
  pauses: Schema.Array(Schema.Struct({ pauseId: FleetPauseId, held: Schema.Boolean })),
});
export type OrchestratorMcpFleetPausesResult = typeof OrchestratorMcpFleetPausesResult.Type;

/**
 * For a linked machine: holds (or releases) one pause on this machine's own scheduler, and reads
 * the scheduler back. Repeating it changes nothing more. While any pause holds, nothing starts.
 */
export const OrchestratorMcpFleetPauseHoldInput = Schema.Struct({
  pauseId: FleetPauseId,
  held: Schema.Boolean,
});
export type OrchestratorMcpFleetPauseHoldInput = typeof OrchestratorMcpFleetPauseHoldInput.Type;

export const OrchestratorMcpFleetPauseHoldResult = Schema.Struct({
  pauseId: FleetPauseId,
  held: Schema.Boolean,
  /** Tasks that could start after the call: 0 while a pause holds. Named for older machines. */
  enabledTasks: NonNegativeInt,
});
export type OrchestratorMcpFleetPauseHoldResult = typeof OrchestratorMcpFleetPauseHoldResult.Type;

/**
 * What a scheduled run's agent reports about its own occurrence: `completed` when the work was done
 * or verified to need none, `incomplete` when a required step could not be done.
 */
export const OrchestratorMcpReportScheduledRunInput = Schema.Struct({
  outcome: Schema.Literals(["completed", "incomplete"]),
  summary: TrimmedNonEmptyString.check(Schema.isMaxLength(1000)),
});
export type OrchestratorMcpReportScheduledRunInput =
  typeof OrchestratorMcpReportScheduledRunInput.Type;

export const OrchestratorMcpReportScheduledRunResult = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  outcome: Schema.Literals(["completed", "incomplete"]),
});
export type OrchestratorMcpReportScheduledRunResult =
  typeof OrchestratorMcpReportScheduledRunResult.Type;

export const OrchestratorMcpReportScheduledRunNoWorkInput = Schema.Struct({
  summary: OrchestratorMcpReportScheduledRunInput.fields.summary,
});
export const OrchestratorMcpReportScheduledRunNoWorkResult = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  outcome: Schema.Literal("no_work"),
});

/** For a linked machine: the shared settings this machine knows, so it can catch up with no client open. */
export const OrchestratorMcpSharedSettingsResult = Schema.Struct({
  versions: Schema.Array(SharedSettingVersion),
});
export type OrchestratorMcpSharedSettingsResult = typeof OrchestratorMcpSharedSettingsResult.Type;

export const OrchestratorMcpUpdateScheduledTaskInput = Schema.Struct({
  ...scheduledTaskModelFields,
  environmentId: OrchestratorMcpEnvironmentTarget,
  scheduledTaskId: ScheduledTaskId,
  prompt: Schema.optional(OrchestratorMcpPrompt),
  ...scheduledTaskPromptFileField,
  title: Schema.optional(OrchestratorMcpTitle),
  schedule: Schema.optional(OrchestratorMcpSchedule),
  description: OrchestratorMcpScheduleTaskInput.fields.description,
  enabled: Schema.optional(Schema.Boolean),
  bindToCurrentThread: Schema.optional(Schema.Boolean),
  shared: Schema.optional(Schema.Boolean),
  oneMachine: Schema.optional(Schema.Boolean),
  excludedMachines: Schema.optional(
    Schema.Array(EnvironmentId).check(Schema.isMaxLength(50)),
  ).annotate({
    description:
      "With shared: machines (t3_environment_links ids) that keep no copy. Replaces the list; omit to keep it.",
  }),
  ...scheduledTaskMachineOrderField,
  placement: Schema.optional(ScheduledTaskPlacement),
  ...scheduledTaskRunConditionField,
  catchUpMissedRun: Schema.optional(Schema.Boolean),
  group: OrchestratorMcpScheduleTaskInput.fields.group,
  delegateProviders: Schema.optional(ScheduledTaskDelegateProviders),
  maxLiveRuns: Schema.optional(ScheduledTaskMaxLiveRuns),
  freshSession: Schema.optional(Schema.Boolean),
  capExemption: OrchestratorMcpScheduleTaskInput.fields.capExemption,
  routingConstraints: OrchestratorMcpScheduleTaskInput.fields.routingConstraints,
});
export type OrchestratorMcpUpdateScheduledTaskInput =
  typeof OrchestratorMcpUpdateScheduledTaskInput.Type;

// Not trimmed: whitespace in a password matters. The check stays out of the advertised schema.
const PastedSecretValue = Schema.String.check(
  Schema.makeFilter((value: string) => value.length > 0, { expected: "a non-empty string" }),
);

const RequestSecretFields = Schema.Array(
  Schema.Struct({
    name: TrimmedNonEmptyString.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]{0,31}$/)),
    label: TrimmedNonEmptyString,
    placeholder: Schema.optional(TrimmedNonEmptyString),
    secret: Schema.optional(Schema.Boolean).annotate({
      description: "false shows the typed value, e.g. an email.",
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

export const OrchestratorMcpRequestSecretInput = Schema.Struct({
  label: TrimmedNonEmptyString.pipe(
    Schema.annotateEncoded({
      description: "Card title, such as 'GitHub webhook secret'.",
    }),
  ),
  reason: TrimmedNonEmptyString.pipe(
    Schema.annotateEncoded({
      description: "What it is for and where to get it. A link goes in `url`.",
    }),
  ),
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

export const OrchestratorMcpAskUserInput = Schema.Struct({
  questions: Schema.Array(
    Schema.Struct({
      question: TrimmedNonEmptyString.pipe(
        Schema.annotateEncoded({
          description: "The money decision, with its cost or risk.",
        }),
      ),
      header: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(24))).annotate({
        description: "Short label, e.g. 'Approve'.",
      }),
      options: Schema.optional(
        Schema.Array(
          Schema.Struct({
            label: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
            description: Schema.optional(TrimmedNonEmptyString),
          }),
        ).check(Schema.isMaxLength(4)),
      ).annotate({ description: "One-tap answers. The user can always type their own." }),
      multiSelect: Schema.optional(Schema.Boolean),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  clientRequestId: Schema.optional(
    OrchestratorMcpClientRequestId.pipe(
      Schema.annotateEncoded({ description: "Retry key for this ask." }),
    ),
  ),
});
export type OrchestratorMcpAskUserInput = typeof OrchestratorMcpAskUserInput.Type;

export const OrchestratorMcpAskUserResult = Schema.Struct({
  status: Schema.Literal("asked").annotate({
    description:
      "Waiting in this thread and in Needs you. The answer arrives as your next message: end your turn.",
  }),
  requestId: RuntimeRequestId,
});
export type OrchestratorMcpAskUserResult = typeof OrchestratorMcpAskUserResult.Type;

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
    note: Schema.String.annotate({
      description: "Linked for agents only: it is not added to the app's machine list.",
    }),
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
  environmentId: EnvironmentId.pipe(
    Schema.annotateEncoded({
      description: "The linked environment to forget, from t3_environment_links.",
    }),
  ),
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

/**
 * A linked environment asking this one to link back to it. The environment that linked this
 * one made a pairing code of its own for it; the code travels only over that link.
 */
export const OrchestratorMcpLinkBackInput = Schema.Struct({
  environmentId: EnvironmentId.pipe(
    Schema.annotateEncoded({
      description: "The environment that linked this one, and the one to link back to.",
    }),
  ),
  label: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "What the user calls it, to name it when it cannot be reached.",
  }),
  urls: Schema.NonEmptyArray(TrimmedNonEmptyString).annotate({
    description: "Where it answers, most preferred first. Only those that prove to be it are used.",
  }),
  pairingCode: TrimmedNonEmptyString.pipe(
    Schema.annotateEncoded({
      description: "A one-use pairing code from that environment.",
    }),
  ),
  access: AuthMcpClientAccess.annotate({
    description: "What agents here may do there.",
  }),
});
export type OrchestratorMcpLinkBackInput = typeof OrchestratorMcpLinkBackInput.Type;

export const OrchestratorMcpLinkBackResult = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  access: AuthMcpClientAccess,
});
export type OrchestratorMcpLinkBackResult = typeof OrchestratorMcpLinkBackResult.Type;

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

/**
 * An open work item that already tracks a failure. Only these allow-listed fields cross to the
 * caller and the child's failure text, never free text taken from the item.
 */
export const OrchestratorMcpKnownIncident = Schema.Struct({
  /** The work item number, as in AB#9409. */
  item: Schema.Number,
  seenCount: Schema.Number,
  /** ISO date of the first sighting. */
  since: Schema.String,
  /** A scoped hint that stops applying at `expiresAt`. */
  workaround: Schema.optional(Schema.String),
  expiresAt: Schema.optional(Schema.String),
});
export type OrchestratorMcpKnownIncident = typeof OrchestratorMcpKnownIncident.Type;

export class OrchestratorMcpFailure extends Schema.TaggedError<OrchestratorMcpFailure>()(
  "OrchestratorMcpFailure",
  {
    code: Schema.Literals([
      "capability_denied",
      "parent_not_active",
      "provider_unavailable",
      "restricted_review_unsupported",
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
      "worktree_commit_unavailable",
      "orchestration_error",
      "thread_credential_required",
      "target_required",
      "memory_short",
      /** The repository already reached its per-repo concurrent implementation thread cap across linked machines. */
      "repo_capacity_full",
      /** A thread whose intent holds no repository slot asked to land or run check:changed. */
      "passive_intent_cannot_land",
      /** The calling thread may not take main's landing turn, such as a child whose landing chat lands its work. */
      "landing_not_allowed",
      /** A fourth review round of one part of a change, refused until it is re-planned or split. */
      "review_round_limit",
      "review_unchanged",
      /** Auto has no account with room where the thread would start, or that T3.CodeShip has no Auto. */
      "auto_mode_unavailable",
      /**
       * A linked environment's answer did not arrive. Check executed to tell a failed handshake
       * from a lost tool reply.
       */
      "no_answer",
      /**
       * No address of a linked environment answered as it, so the call was not sent there. A call
       * sent earlier with the same clientRequestId may still have arrived.
       */
      "unreachable",
      "peer_offline",
      "peer_framing_error",
      "peer_envelope_error",
      "peer_schema_error",
      /** A known different peer version returned a tool result this version cannot read. */
      "version_mismatch",
      /** The provider refused a requested option value as the child's session opened. */
      "option_unsupported",
    ]),
    message: Schema.String,
    /** Whether the requested tool could have executed on the linked environment. */
    executed: Schema.optional(Schema.Literals(["no", "unknown"])),
    tool: Schema.optional(Schema.String),
    /** A result-schema path with dynamic keys removed. */
    schemaPath: Schema.optional(Schema.String),
    /** The refused option id, with `value`, for `option_unsupported`. */
    option: Schema.optional(Schema.String),
    value: Schema.optional(Schema.String),
    /** The options the launch would have run with, so the caller need not guess what was refused. */
    effectiveOptions: Schema.optional(Schema.Array(ProviderOptionSelection)),
    knownIncident: Schema.optional(OrchestratorMcpKnownIncident),
    /** Which implementation gate refused a `repo_capacity_full` start, when one did. Only older servers send `landing_buffer_full`. */
    gateFailure: Schema.optional(
      Schema.Literals(["machine_full", "main_red", "landing_buffer_full"]),
    ),
  },
) {}
