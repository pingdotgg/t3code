import {
  CommandId,
  ProviderDriverKind,
  type RunId,
  idleCompactionOf,
  isProviderAvailable,
  MessageId,
  type ModelSelection,
  NodeId,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  TurnItemId,
  type OrchestrationV2ForceStopThreadResult,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type EnvironmentId,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type OrchestrationV2TurnItem,
  PIPELINE_MAX_STEPS,
  PIPELINE_NAME_MAX_LENGTH,
  PIPELINE_STEP_ID_MAX_LENGTH,
  PIPELINE_STEP_SKILLS_MAX,
  type PipelineDefinition,
  type PipelineError,
  type PipelineRun,
  type PipelineRunId,
  type PipelineRunStatus,
  type PipelineStep,
  PipelineStepId,
  type PipelineUpsertInput,
  normalizeSkillName,
  pipelineDefinitionIssues,
  resolvePipelineStepCompaction,
  resolvePipelineStepKey,
  OrchestratorMcpFailure,
  type OrchestratorMcpCapabilitiesInput,
  type OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpModelOption,
  type OrchestratorMcpCreateThreadsInput,
  type OrchestratorMcpCreateThreadsResult,
  type OrchestratorMcpCreatedThread,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpDeleteScheduledTaskInput,
  type OrchestratorMcpRequestSecretInput,
  type OrchestratorMcpRequestSecretResult,
  type OrchestratorMcpDeleteScheduledTaskResult,
  type OrchestratorMcpContinuePipelineInput,
  type OrchestratorMcpEscalateToPipelineCoordinatorInput,
  type OrchestratorMcpEscalateToPipelineCoordinatorResult,
  type OrchestratorMcpHandoffPipelineStepInput,
  type OrchestratorMcpHandoffPipelineStepResult,
  type OrchestratorMcpRerunPipelineInput,
  type OrchestratorMcpRevisePipelineStepInput,
  type OrchestratorMcpDeletePipelineInput,
  type OrchestratorMcpDeletePipelineResult,
  type OrchestratorMcpGetPipelineInput,
  type OrchestratorMcpListPipelinesResult,
  type OrchestratorMcpPipeline,
  type OrchestratorMcpSavePipelineInput,
  type OrchestratorMcpListScheduledTasksResult,
  type OrchestratorMcpListPipelineRunsInput,
  type OrchestratorMcpListPipelineRunsResult,
  type OrchestratorMcpPipelineRun,
  type OrchestratorMcpPipelineRunAttention,
  type OrchestratorMcpPipelineRunInput,
  type OrchestratorMcpPipelineRunListItem,
  type OrchestratorMcpStartPipelineInput,
  type OrchestratorMcpScheduledTask,
  type OrchestratorMcpScheduleTaskInput,
  type OrchestratorMcpScheduleTaskResult,
  type OrchestratorMcpTarget,
  type OrchestratorMcpTaskCancelInput,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpUpdateScheduledTaskInput,
  type OrchestratorMcpListScheduledTasksInput,
  type ProjectId,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadForceStopInput,
  type OrchestratorMcpThreadInterruptInput,
  type OrchestratorMcpThreadInterruptResult,
  type OrchestratorMcpThreadListInput,
  type OrchestratorMcpThreadListItem,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadTimelineItem,
  type OrchestratorMcpThreadWaitInput,
  type OrchestratorMcpThreadWaitResult,
  type ProviderInteractionMode,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  ProviderRequestKind,
  type RuntimeMode,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
  scheduledTaskEffectiveSendMode,
  scheduledTaskThreadMode,
  type ServerProvider,
  type ServerProviderModel,
  ThreadId,
  isOrchestrationV2WorkActive,
  latestProviderTurnForAttempt,
  orchestratorMcpThreadReadOnly,
  resolveProjectProviderInstanceEnabled,
  liveQuestionRequestIds,
  SECRET_REQUEST_UNSAVED_NOTE,
} from "@t3tools/contracts";
import { getProviderOptionCurrentValue, withLegacyUltracodeEffort } from "@t3tools/shared/model";
import {
  backgroundWorkHoldsCompletion,
  classifyBackgroundWait,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveModelFavoriteSlug } from "@t3tools/shared/serverSettings";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { threadPullRequestUpdatedAtMs } from "@t3tools/shared/threadPullRequests";
import {
  normalizeThreadPullRequestKey,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
  subagentStopNotice,
  delegatedTaskProgress,
  delegatedTaskReportRuns,
  monitorUpdateRunIds,
} from "@t3tools/provider-core/server/subagentProjection";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
} from "../orchestration-v2/ProjectionStore.ts";
import {
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  runOutcome,
} from "../orchestration-v2/RestartBackgroundNote.ts";
import * as HostAdmission from "../orchestration-v2/HostAdmission.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { placeholderThreadTitle } from "../orchestration-v2/placeholderThreadTitle.ts";
import { firstLineTitle } from "./firstLineTitle.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as PipelineService from "../pipelines/PipelineService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  clientModeCeiling,
  type McpInvocationScope,
  type McpThreadInvocationScope,
  requireThreadScope,
  threadLinkFor,
} from "./McpInvocationContext.ts";
import * as SpawnGroup from "./spawnGroup.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as HistoryReads from "../diagnostics/HistoryReads.ts";
import {
  interactionModeRank,
  refuseAgentModePick,
  resolveInteractionMode,
  resolveRuntimeMode,
  runtimeModeRank,
  taskPrompt,
} from "./delegatedTaskModes.ts";
import {
  assertSendableThread,
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  assertTargetWithinLimits,
  isLiveCallerShell,
  readableDelegatedTaskId,
  threadNotFound,
  validateThreadWaitTimeoutMs,
} from "./threadAccess.ts";
import { WITHHELD, withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import type { IssueLaunchPlan } from "../issue/IssueLaunchService.ts";
import { withIssueBranch } from "./issueLaunch.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import { resolveStepIds } from "@t3tools/shared/pipelineStepIds";

const DEFAULT_SECRET_REQUEST_TIMEOUT_MS = 10 * 60 * 1_000;
const MAX_SECRET_REQUEST_TIMEOUT_MS = 60 * 60 * 1_000;
const TASK_WAKE_EVENTS = [
  { thread: "parent", eventType: "subagent.updated" },
  { thread: "child", eventType: "run.updated" },
  { thread: "child", eventType: "subagent.updated" },
  { thread: "child", eventType: "provider-thread.updated" },
  { thread: "child", eventType: "runtime-request.updated" },
] as const;
const SECRET_REQUEST_POLL_INTERVAL_MS = 500;
const SECRET_REQUEST_STEER_DELIVERY_WAIT_MS = 500;
const MAX_LISTED_TASKS = 10;
const DEFAULT_THREAD_LIST_LIMIT = 10;
const DEFAULT_PIPELINE_RUN_LIST_LIMIT = 20;
const LIVE_PIPELINE_RUN_STATUSES: ReadonlyArray<PipelineRunStatus> = ["running", "paused"];
const DEFAULT_THREAD_READ_LIMIT = 10;
const DEFAULT_THREAD_RUN_LIMIT = 1;
const DEFAULT_THREAD_ITEM_MAX_CHARS = 500;
const THREAD_READ_TRUNCATED_NOTE =
  "Some items are cut off (`textTruncated`). For the rest, raise `maxCharsPerItem`, or read again with that `itemId` and `textOffset=nextTextOffset`.";
const THREAD_PULL_REQUEST_PREVIEW_LIMIT = 5;
// Claude Code saves MCP results over ~25k tokens to a file instead of showing them. Bytes, not
// chars: CJK text runs near one token per char, which a char budget lets through at 30k tokens.
const THREAD_READ_RESULT_MAX_BYTES = 30_000;

const titleGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function promptTitle(prompt: string): string {
  const line = prompt.split(/[\r\n\u2028\u2029]/, 1)[0]?.trim() ?? "";
  if (line.length <= 80) return line;
  // Cut between grapheme clusters so a flag or joined emoji is never left half drawn.
  let title = "";
  for (const { segment } of titleGraphemes.segment(line)) {
    if (title.length + segment.length > 80) break;
    title += segment;
  }
  return title;
}

interface ResolvedTarget {
  readonly modelSelection: ModelSelection;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
}

type TerminalTaskStatus = Extract<
  OrchestratorMcpDelegateTaskResult["status"],
  "completed" | "failed" | "cancelled" | "interrupted"
>;

export interface OrchestratorMcpServiceShape {
  readonly capabilities: (
    scope: McpInvocationScope,
    input?: OrchestratorMcpCapabilitiesInput,
  ) => Effect.Effect<OrchestratorMcpCapabilitiesResult, OrchestratorMcpFailure>;
  readonly delegateTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDelegateTaskInput,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly taskStatus: (
    scope: McpInvocationScope,
    taskId: NodeId,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly cancelTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpTaskCancelInput,
  ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
  readonly createThreads: (
    scope: McpInvocationScope,
    input: OrchestratorMcpCreateThreadsInput,
  ) => Effect.Effect<OrchestratorMcpCreateThreadsResult, OrchestratorMcpFailure>;
  readonly scheduleTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpScheduleTaskInput,
  ) => Effect.Effect<OrchestratorMcpScheduleTaskResult, OrchestratorMcpFailure>;
  readonly listScheduledTasks: (
    scope: McpInvocationScope,
    input: OrchestratorMcpListScheduledTasksInput,
  ) => Effect.Effect<OrchestratorMcpListScheduledTasksResult, OrchestratorMcpFailure>;
  readonly updateScheduledTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpUpdateScheduledTaskInput,
  ) => Effect.Effect<OrchestratorMcpScheduleTaskResult, OrchestratorMcpFailure>;
  readonly deleteScheduledTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDeleteScheduledTaskInput,
  ) => Effect.Effect<OrchestratorMcpDeleteScheduledTaskResult, OrchestratorMcpFailure>;
  readonly listPipelines: (
    scope: McpInvocationScope,
  ) => Effect.Effect<OrchestratorMcpListPipelinesResult, OrchestratorMcpFailure>;
  readonly getPipeline: (
    scope: McpInvocationScope,
    input: OrchestratorMcpGetPipelineInput,
  ) => Effect.Effect<OrchestratorMcpPipeline, OrchestratorMcpFailure>;
  readonly savePipeline: (
    scope: McpInvocationScope,
    input: OrchestratorMcpSavePipelineInput,
  ) => Effect.Effect<OrchestratorMcpPipeline, OrchestratorMcpFailure>;
  readonly deletePipeline: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDeletePipelineInput,
  ) => Effect.Effect<OrchestratorMcpDeletePipelineResult, OrchestratorMcpFailure>;
  /**
   * Steps run at the caller's runtime mode or narrower. A plan-mode caller is refused. From an
   * issue, the worktree takes its branch, the run carries it as context and links its parent.
   */
  readonly startPipeline: (
    scope: McpInvocationScope,
    input: OrchestratorMcpStartPipelineInput & { readonly issueLaunch?: IssueLaunchPlan },
  ) => Effect.Effect<OrchestratorMcpPipelineRun, OrchestratorMcpFailure>;
  readonly pipelineStatus: (
    scope: McpInvocationScope,
    input: OrchestratorMcpPipelineRunInput,
  ) => Effect.Effect<OrchestratorMcpPipelineRun, OrchestratorMcpFailure>;
  readonly listPipelineRuns: (
    scope: McpInvocationScope,
    input: OrchestratorMcpListPipelineRunsInput,
  ) => Effect.Effect<OrchestratorMcpListPipelineRunsResult, OrchestratorMcpFailure>;
  readonly continuePipeline: (
    scope: McpInvocationScope,
    input: OrchestratorMcpContinuePipelineInput,
  ) => Effect.Effect<OrchestratorMcpPipelineRun, OrchestratorMcpFailure>;
  readonly cancelPipeline: (
    scope: McpInvocationScope,
    input: OrchestratorMcpPipelineRunInput,
  ) => Effect.Effect<OrchestratorMcpPipelineRun, OrchestratorMcpFailure>;
  readonly rerunPipelineStep: (
    scope: McpInvocationScope,
    input: OrchestratorMcpRerunPipelineInput,
  ) => Effect.Effect<OrchestratorMcpPipelineRun, OrchestratorMcpFailure>;
  /** Refused from the run's own step threads, so steps cannot route feedback upstream. */
  readonly revisePipelineStep: (
    scope: McpInvocationScope,
    input: OrchestratorMcpRevisePipelineStepInput,
  ) => Effect.Effect<OrchestratorMcpPipelineRun, OrchestratorMcpFailure>;
  /** Only from a pipeline step's own thread. */
  readonly escalateToPipelineCoordinator: (
    scope: McpInvocationScope,
    input: OrchestratorMcpEscalateToPipelineCoordinatorInput,
  ) => Effect.Effect<OrchestratorMcpEscalateToPipelineCoordinatorResult, OrchestratorMcpFailure>;
  /** Only from a pipeline step's own thread. */
  readonly handoffPipelineStep: (
    scope: McpInvocationScope,
    input: OrchestratorMcpHandoffPipelineStepInput,
  ) => Effect.Effect<OrchestratorMcpHandoffPipelineStepResult, OrchestratorMcpFailure>;
  /** Only status reaches the agent, never this value. */
  readonly requestSecret: (
    scope: McpInvocationScope,
    input: OrchestratorMcpRequestSecretInput,
  ) => Effect.Effect<OrchestratorMcpRequestSecretResult, OrchestratorMcpFailure>;
  readonly listThreads: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadListInput,
  ) => Effect.Effect<OrchestratorMcpThreadListResult, OrchestratorMcpFailure>;
  readonly readThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadReadInput,
  ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>;
  readonly sendToThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadSendInput,
  ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
  readonly waitForThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadWaitInput,
  ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
  readonly interruptThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadInterruptInput,
  ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
  readonly forceStopThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadForceStopInput,
  ) => Effect.Effect<OrchestrationV2ForceStopThreadResult, OrchestratorMcpFailure>;
}

export class OrchestratorMcpService extends Context.Service<
  OrchestratorMcpService,
  OrchestratorMcpServiceShape
>()("t3/mcp/OrchestratorMcpService") {}

export const isThreadManagementError = Schema.is(ThreadManagementService.ThreadManagementError);

function failure(code: OrchestratorMcpFailure["code"], message: string): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({ code, message });
}

export function threadManagementFailure(error: unknown): OrchestratorMcpFailure {
  if (!isThreadManagementError(error)) return failure("orchestration_error", errorMessage(error));
  switch (error._tag) {
    case "ThreadManagementThreadNotFoundError":
      return failure("thread_not_found", error.message);
    case "ThreadManagementRunNotFoundError":
      return failure("run_not_found", error.message);
    case "ThreadManagementThreadArchivedError":
    case "ThreadManagementWorktreeRestoreError":
      return failure("thread_not_sendable", error.message);
    case "ThreadManagementNoSteerableRunError":
      return failure(
        "thread_not_sendable",
        `${error.message} Send with mode: "auto" or "queue" to start a new turn there.`,
      );
    case "ThreadManagementRunOutputRejectedError":
      return failure("invalid_request", error.message);
    case "ThreadManagementThreadNotInterruptibleError":
      return failure("thread_not_interruptible", error.message);
    case "ThreadManagementProjectionLoadError":
    case "ThreadManagementProjectThreadsListError":
    case "ThreadManagementDurableRunProjectionError":
      return failure("orchestration_error", error.message);
    case "ThreadManagementProviderInstanceDisabledError":
      return failure("invalid_request", error.message);
  }
}

// Without a reason, a Stop reads as the user's (see RUN_STOPPED_BY_USER_REASON).
function agentStopReason(reason: string | undefined): string {
  return reason === undefined ? "Stopped by an agent" : `Stopped by an agent: ${reason}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// PipelineService sets `cause` only on storage, launch, and id-allocation failures. Its other
// errors are a request the caller can fix, and their messages are written for the agent.
function pipelineFailure(error: PipelineError): OrchestratorMcpFailure {
  return error.cause === undefined
    ? failure("invalid_request", error.message)
    : failure("orchestration_error", "The pipeline service failed. Try again, or tell the user.");
}

function pipelineView(pipeline: PipelineDefinition): OrchestratorMcpPipeline {
  return {
    pipelineId: pipeline.id,
    name: pipeline.name,
    updatedAt: pipeline.updatedAt,
    promptOptional: pipeline.promptOptional,
    defaultPrompt: pipeline.defaultPrompt,
    steps: pipeline.steps.map((step, index) => ({
      stepId: step.id,
      name: step.name,
      providerInstanceId: step.modelSelection.instanceId,
      model: step.modelSelection.model,
      options: Object.fromEntries(
        (step.modelSelection.options ?? []).map((option) => [option.id, option.value]),
      ),
      runtimeMode: step.runtimeMode,
      skills: step.skills,
      promptTemplate: step.promptTemplate,
      pauseBefore: step.pauseBefore,
      compactAfterHandoff: resolvePipelineStepCompaction(pipeline.steps, index),
    })),
  };
}

interface PipelineStepFields {
  readonly name?: string | undefined;
  readonly promptTemplate?: string | undefined;
  readonly providerInstanceId?: PipelineStep["modelSelection"]["instanceId"] | undefined;
  readonly model?: string | undefined;
  readonly options?: PipelineStep["modelSelection"]["options"] | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly skills?: ReadonlyArray<string> | undefined;
  readonly pauseBefore?: boolean | undefined;
  readonly compactAfterHandoff?: boolean | undefined;
}

const REVISION_FEEDBACK_PREVIEW_CHARS = 500;
/** How far up a caller's thread lineage the step-of-this-run check looks. */
const PIPELINE_LINEAGE_MAX_HOPS = 8;

/** The run's own coordinator chat acts for the user; the server can only check who is asking. */
const isRunCoordinator = (
  parent: Pick<OrchestrationV2ThreadProjection, "thread"> | undefined,
  run: Pick<PipelineRun, "parentThreadId">,
) => parent?.thread.id === run.parentThreadId;

function pipelineRunSummary(
  environmentId: EnvironmentId,
  run: PipelineRun,
): OrchestratorMcpPipelineRun {
  return {
    runId: run.id,
    pipelineId: run.pipelineId,
    name: run.definition.name,
    projectId: run.projectId,
    threadId: run.parentThreadId,
    link: formatThreadLink({ environmentId, threadId: run.parentThreadId }),
    status: run.status,
    pauseReason: run.pauseReason,
    error: run.error,
    currentStepIndex: run.currentStepIndex,
    revisions: run.revisions.map((revision) => ({
      stepIndex: revision.stepIndex,
      stepId: revision.stepId,
      feedback:
        revision.feedback.length > REVISION_FEEDBACK_PREVIEW_CHARS
          ? `${revision.feedback.slice(0, REVISION_FEEDBACK_PREVIEW_CHARS)}…`
          : revision.feedback,
      author: revision.author,
      createdAt: revision.createdAt,
    })),
    steps: run.steps.map((step) => ({
      index: step.index,
      stepId: step.stepId,
      name: run.definition.steps[step.index]?.name ?? step.stepId,
      status: step.status,
      attempt: step.attempt,
      threadId: step.childThreadId,
      ...(step.childThreadId === null
        ? {}
        : { link: formatThreadLink({ environmentId, threadId: step.childThreadId }) }),
      outputPreview: step.outputPreview,
      handedOff: step.handedOff,
      error: step.error,
    })),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    completedAt: run.completedAt,
  };
}

function pipelineRunListItem(
  environmentId: EnvironmentId,
  run: PipelineRun,
  attention: OrchestratorMcpPipelineRunAttention | null,
): OrchestratorMcpPipelineRunListItem {
  const { revisions: _revisions, steps, ...summary } = pipelineRunSummary(environmentId, run);
  return {
    ...summary,
    attention,
    steps: steps.map(({ outputPreview: _outputPreview, ...step }) => step),
  };
}

function scheduledTaskSummary(task: ScheduledTask, mayRun: boolean): OrchestratorMcpScheduledTask {
  return {
    scheduledTaskId: task.id,
    title: task.title,
    prompt: task.prompt,
    enabled: task.enabled,
    projectId: task.projectId,
    boundThreadId: task.threadId,
    freshSession: scheduledTaskThreadMode(task) === "fresh_session",
    // A fresh-session or new-thread task always queues; the stored mode returns with `continue`.
    sendMode: scheduledTaskEffectiveSendMode(task),
    schedule: task.schedule,
    nextRunAt: task.nextRunAt,
    lastRunStatus:
      task.lastRunQueued && task.lastRunStatus === "succeeded" ? "running" : task.lastRunStatus,
    ...(task.lastRunQueued ? { lastRunQueued: true } : {}),
    ...(task.webhook?.url == null || !mayRun || task.blockedByPolicy !== undefined
      ? {}
      : { webhookUrl: task.webhook.url }),
    ...(task.webhook === undefined
      ? {}
      : { webhookSignature: task.webhook.hasSecret ? "set" : "none" }),
    ...(task.blockedByPolicy === undefined ? {} : { blockedByPolicy: task.blockedByPolicy }),
  };
}

/**
 * Large catalogs (OpenCode, Cursor, Pi) can list hundreds of models, so agents
 * get a short list by default and search for the rest. These providers have
 * small official catalogs, so all their current models are listed.
 */
const FULL_CATALOG_DRIVERS: ReadonlySet<string> = new Set(["codex", "claudeAgent", "muse"]);
const LISTED_MODEL_LIMIT = 8;

type ModelPreferences =
  | { readonly hiddenModels: ReadonlyArray<string>; readonly modelOrder: ReadonlyArray<string> }
  | undefined;

/** The models the user has not hidden, in their chosen order. */
function visibleModels(provider: ServerProvider, preferences: ModelPreferences) {
  const order = preferences?.modelOrder ?? [];
  const rank = new Map(order.map((slug, index) => [slug, index]));
  const rankOf = (model: ServerProviderModel) => rank.get(model.slug) ?? order.length;
  return provider.models
    .filter((model) => model.isCustom || !preferences?.hiddenModels?.includes(model.slug))
    .toSorted((a, b) => rankOf(a) - rankOf(b));
}

/**
 * Lists visible models, keeping pinned models and limiting large catalogs by default.
 * Whole provider words select the provider; partial words filter models when any match.
 */
function listCapabilityModels(input: {
  readonly provider: ServerProvider;
  readonly preferences: ModelPreferences;
  readonly isPinned: (model: ServerProviderModel) => boolean;
  readonly searchTerms: ReadonlyArray<string>;
}) {
  const visible = visibleModels(input.provider, input.preferences);
  const { instanceId, driver, displayName } = input.provider;
  const providerText = `${instanceId} ${driver} ${displayName ?? ""}`
    .normalize("NFD")
    .toLowerCase();
  // Whole ids like "codex-work" and their parts both name the provider.
  const providerWords = new Set([
    ...providerText.split(/\s+/),
    ...providerText.split(/[^\p{L}\p{N}\p{M}]+/u),
  ]);
  const modelText = (model: ServerProviderModel) =>
    `${model.slug} ${model.name} ${model.subProvider ?? ""}`.normalize("NFD").toLowerCase();
  // Part of a provider word ("agent" in "claudeAgent") names the provider unless a model matches it.
  const modelTerms = input.searchTerms.filter(
    (term) =>
      !providerWords.has(term) &&
      (!providerText.includes(term) || visible.some((model) => modelText(model).includes(term))),
  );
  if (modelTerms.length > 0) {
    const matches = visible.filter((model) => {
      const text = modelText(model);
      return modelTerms.every((term) => text.includes(term));
    });
    const listed = matches.slice(0, LISTED_MODEL_LIMIT);
    return { listed, omitted: matches.length - listed.length };
  }
  const current = visible.filter((model) => !model.isLegacy);
  const shown = new Set(
    FULL_CATALOG_DRIVERS.has(input.provider.driver)
      ? current
      : current.slice(0, LISTED_MODEL_LIMIT),
  );
  const listed = visible.filter((model) => input.isPinned(model) || shown.has(model));
  return { listed, omitted: visible.length - listed.length };
}

/** Names advertised slugs to retry with: same last `/` segment first, else a short list. */
function advertisedModelsHint(models: ReadonlyArray<ServerProviderModel>, requested: string) {
  const lastSegment = (slug: string) => slug.slice(slug.lastIndexOf("/") + 1).toLowerCase();
  const wanted = lastSegment(requested);
  const close = models.filter((model) => lastSegment(model.slug) === wanted);
  if (close.length > 0) {
    return `Did you mean ${close
      .slice(0, LISTED_MODEL_LIMIT)
      .map((model) => model.slug)
      .join(", ")}?`;
  }
  const listed = models
    .toSorted((a, b) => Number(a.isLegacy ?? false) - Number(b.isLegacy ?? false))
    .slice(0, LISTED_MODEL_LIMIT);
  const omitted = models.length - listed.length;
  return `Advertised models: ${listed.map((model) => model.slug).join(", ")}${
    omitted > 0 ? ` and ${omitted} more; orchestrator_capabilities with search finds them` : ""
  }.`;
}

/** Option ids and allowed values are all a delegating agent needs; labels are UI copy. */
function capabilityModelOption(descriptor: ProviderOptionDescriptor): OrchestratorMcpModelOption {
  const defaultValue = getProviderOptionCurrentValue(descriptor);
  return {
    id: descriptor.id,
    values:
      descriptor.type === "boolean" ? [false, true] : descriptor.options.map((choice) => choice.id),
    ...(defaultValue === undefined ? {} : { default: defaultValue }),
  };
}

const ACP_DRIVER_KIND = ProviderDriverKind.make("acpRegistry");

const advertisedModel = (provider: ServerProvider, model: string) =>
  provider.models.find((candidate) => candidate.slug === model) ??
  provider.models.find((candidate) =>
    candidate.aliases?.some((alias) => alias.toLowerCase() === model.toLowerCase()),
  );

/** Antigravity 1.3 IDs append the thinking level (`gemini-3.8-flash-high`); the agent still accepts them. */
function antigravitySuffixedModel(provider: ServerProvider, model: string) {
  if (provider.driver !== "antigravity" || advertisedModel(provider, model)) return;
  const separator = model.lastIndexOf("-");
  if (separator === -1) return;
  const family = model.slice(0, separator);
  const value = model.slice(separator + 1);
  const thinking = provider.models
    .find((candidate) => candidate.slug === family)
    ?.capabilities?.optionDescriptors?.find(
      (descriptor) => descriptor.type === "select" && descriptor.role === "reasoning",
    );
  if (thinking?.type === "select" && thinking.options.some((choice) => choice.id === value)) {
    return { model: family, thinking: { id: thinking.id, value } };
  }
}

/** A folder's own provider config can add models that only its workspace snapshot lists. */
export const withWorkspaceModels = (
  providers: ReadonlyArray<ServerProvider>,
  cwd: string | undefined,
): ReadonlyArray<ServerProvider> =>
  cwd === undefined
    ? providers
    : providers.map((provider) => {
        const models = provider.workspaceSnapshots?.find(
          (snapshot) => snapshot.cwd === cwd,
        )?.models;
        return models === undefined ? provider : { ...provider, models };
      });

const withV = (version: string) => (version.startsWith("v") ? version : `v${version}`);

/**
 * On the generic ACP driver an unlisted model can belong to the catalog another picked option
 * switches to (an agent's provider choice). Returns the listed model whose descriptors offer that
 * switch; the ACP session checks the model against the catalog the agent advertises after applying
 * it. Other drivers hand an unknown slug straight to their CLI, so they keep the up-front refusal.
 */
export const modelCatalogSwitchedByOptions = (
  provider: ServerProvider,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
) => {
  if (
    provider.driver !== ACP_DRIVER_KIND ||
    options === undefined ||
    advertisedModel(provider, model) !== undefined
  ) {
    return undefined;
  }
  return provider.models.find((candidate) =>
    options.some((selection) => {
      const descriptor = candidate.capabilities?.optionDescriptors?.find(
        (entry) => entry.id === selection.id,
      );
      return (
        descriptor?.type === "select" &&
        descriptor.role === undefined &&
        descriptor.currentValue !== selection.value &&
        descriptor.options.some((choice) => choice.id === selection.value)
      );
    }),
  );
};

/** A provider that lists no models accepts any slug. */
export const requireAdvertisedModel = (provider: ServerProvider, model: string) => {
  if (provider.models.length === 0 || advertisedModel(provider, model) !== undefined) {
    return Effect.void;
  }
  const updateRequired = provider.updateRequiredModels?.find(
    (candidate) => candidate.slug === model,
  );
  const detectedVersion = provider.installedVersion ?? provider.version;
  return Effect.fail(
    failure(
      "model_unavailable",
      updateRequired === undefined
        ? `Model ${model} is not advertised by provider ${provider.instanceId}. ${advertisedModelsHint(provider.models, model)}`
        : `Model ${model} needs provider ${provider.instanceId} at ${withV(updateRequired.minVersion)} or newer, but the detected CLI is ${detectedVersion === null ? "an unknown version" : withV(detectedVersion)}. Ask the user to update it or point the provider's binary path at a newer install.`,
    ),
  );
};

function providerConstraints(
  provider: ServerProvider | undefined,
  supportsOrchestrationV2: boolean,
): ReadonlyArray<string> {
  const constraints: Array<string> = [];
  if (!supportsOrchestrationV2) {
    constraints.push("No V2 provider adapter is registered.");
  }
  if (provider === undefined) return constraints;
  if (!isProviderAvailable(provider)) {
    constraints.push(provider.unavailableReason ?? "Provider driver is unavailable.");
  }
  if (!provider.enabled) {
    constraints.push("Provider instance is disabled.");
    // Disabled snapshots contain placeholders for installation, health, and auth.
    return constraints;
  }
  if (!provider.installed) constraints.push("Provider executable is not installed.");
  if (provider.status === "error" || provider.status === "disabled") {
    constraints.push(provider.message ?? `Provider status is ${provider.status}.`);
  }
  if (provider.auth.status === "unauthenticated") {
    constraints.push("Provider is not authenticated.");
  }
  return constraints;
}

/** Older persisted selections or providers without descriptors can still hold options a model does not declare. */
function knownOptions(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (options === undefined || descriptors === undefined) return options;
  return options.filter((option) => descriptors.some((descriptor) => descriptor.id === option.id));
}

/** Skip checks without descriptors; reject duplicate IDs because consumers disagree on precedence. */
function invalidOptionSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const seen = new Set<string>();
  for (const selection of selections) {
    if (seen.has(selection.id)) {
      problems.push(`Option ${selection.id} was specified more than once.`);
      continue;
    }
    seen.add(selection.id);
    if (descriptors === undefined) continue;
    const descriptor = descriptors.find((candidate) => candidate.id === selection.id);
    if (descriptor === undefined) {
      const known = descriptors.map((candidate) => candidate.id).join(", ");
      problems.push(`Unknown option ${selection.id}; supported options: ${known || "none"}.`);
      continue;
    }
    if (descriptor.type === "boolean" && typeof selection.value !== "boolean") {
      problems.push(`Option ${selection.id} expects a boolean value.`);
      continue;
    }
    if (
      descriptor.type === "select" &&
      !descriptor.options.some((choice) => choice.id === selection.value)
    ) {
      const choices = descriptor.options.map((choice) => choice.id).join(", ");
      problems.push(`Option ${selection.id} must be one of: ${choices}.`);
    }
  }
  return problems;
}

/** Validate and normalize requested options against the model's advertised option descriptors. */
export const validateModelOptions = (
  provider: ServerProvider,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptorModel: ServerProviderModel | undefined = advertisedModel(provider, model),
): Effect.Effect<ReadonlyArray<ProviderOptionSelection> | undefined, OrchestratorMcpFailure> => {
  const descriptors = descriptorModel?.capabilities?.optionDescriptors;
  const normalized = withLegacyUltracodeEffort(descriptors, options);
  if (normalized === undefined) return Effect.undefined;
  const invalid = invalidOptionSelections(normalized, descriptors);
  return invalid.length > 0
    ? Effect.fail(
        failure(
          "invalid_request",
          `Model ${model} on provider ${provider.instanceId} rejected options: ${invalid.join(" ")}`,
        ),
      )
    : Effect.succeed(normalized);
};

function taskStatusForRun(
  run: Pick<OrchestrationV2Run, "status" | "restartCancelledBackgroundWork"> | undefined,
): OrchestratorMcpDelegateTaskResult["status"] {
  switch (run === undefined ? undefined : runOutcome(run)) {
    case "queued":
      return "queued";
    case "starting":
      return "starting";
    case "waiting":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "rolled_back":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    case "preparing":
    case "running":
    case undefined:
      return "running";
  }
}

function delegatedTaskRun(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
): OrchestrationV2Run | undefined {
  const taskRun = childProjection.runs.find((run) => run.delegatedTaskId === task.id);
  if (taskRun !== undefined) return taskRun;
  const spawnTransfer = childProjection.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_spawn" &&
      transfer.sourceThreadId === task.threadId &&
      transfer.targetThreadId === task.childThreadId,
  );
  if (spawnTransfer === undefined) {
    return childProjection.runs[0];
  }
  return spawnTransfer.targetRunId === null
    ? undefined
    : childProjection.runs.find((run) => run.id === spawnTransfer.targetRunId);
}

function hasPendingChildRuns(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
): boolean {
  return childProjection.runs.some(
    (run) =>
      !ThreadManagementService.isTerminalRunStatus(run.status) &&
      !(run.status === "queued" && run.queueHeld === true) &&
      (delegatedRun === undefined || run.ordinal > delegatedRun.ordinal),
  );
}

function isTerminalTaskStatus(
  status: OrchestratorMcpDelegateTaskResult["status"],
): status is TerminalTaskStatus {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

function endsTaskWait(result: OrchestratorMcpDelegateTaskResult): boolean {
  return (
    result.hasPendingQuestion ||
    result.pendingApproval !== null ||
    isTerminalTaskStatus(result.status)
  );
}

const isApprovalRequestKind = Schema.is(ProviderRequestKind);
const isPipelineStepId = Schema.is(PipelineStepId);

function pendingTaskApproval(
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "nodes" | "runtimeRequests">,
  taskId: NodeId,
  originalRun: OrchestrationV2Run | undefined,
) {
  const taskRunIds = new Set(
    child.runs
      .filter(
        (run) =>
          !ThreadManagementService.isTerminalRunStatus(run.status) &&
          (run.delegatedTaskId === taskId ||
            // Legacy tasks own only their original run, not later turns in the child thread.
            (run.delegatedTaskId === undefined && run.id === originalRun?.id)),
      )
      .map((run) => run.id),
  );
  let approval: OrchestratorMcpDelegateTaskResult["pendingApproval"] = null;
  let oldestCreatedAt = Infinity;
  for (const request of child.runtimeRequests) {
    if (
      request.status !== "pending" ||
      request.responseCapability.type !== "live" ||
      !isApprovalRequestKind(request.kind)
    ) {
      continue;
    }
    const runId = child.nodes.find((node) => node.id === request.nodeId)?.runId;
    if (runId === undefined || runId === null || !taskRunIds.has(runId)) continue;
    const createdAt = DateTime.toEpochMillis(request.createdAt);
    if (createdAt < oldestCreatedAt) {
      oldestCreatedAt = createdAt;
      approval = { requestId: request.id, kind: request.kind, runId };
    }
  }
  return approval;
}

/** Every task `directAppOwnedChildTasks` can return, so callers load only those. */
function directChildTaskIds(
  target: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  returnedRunIds: ReadonlySet<RunId | null>,
): ReadonlyArray<NodeId> {
  const ids = new Set<NodeId>();
  if (target.thread.forkedFrom?.type === "node") ids.add(target.thread.forkedFrom.nodeId);
  for (const run of target.runs) {
    if (returnedRunIds.has(run.id) && run.delegatedTaskId !== undefined) {
      ids.add(run.delegatedTaskId);
    }
  }
  return [...ids];
}

function directAppOwnedChildTasks(
  parent: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">,
  target: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  returnedRunIds: ReadonlySet<RunId | null>,
): ReadonlyArray<OrchestrationV2Subagent> {
  if (
    target.thread.lineage.parentThreadId !== parent.thread.id ||
    target.thread.lineage.relationshipToParent !== "subagent"
  ) {
    return [];
  }
  const original = parent.subagents.find(
    (task) =>
      task.origin === "app_owned" &&
      task.threadId === parent.thread.id &&
      task.id ===
        (target.thread.forkedFrom?.type === "node" ? target.thread.forkedFrom.nodeId : undefined) &&
      task.childThreadId === target.thread.id,
  );
  const taskIds = new Set(
    target.runs
      .filter((run) => returnedRunIds.has(run.id))
      .map((run) => run.delegatedTaskId ?? original?.id),
  );
  return parent.subagents.filter(
    (task) =>
      taskIds.has(task.id) &&
      task.origin === "app_owned" &&
      task.childThreadId === target.thread.id,
  );
}

// The child's transfers include the results it sent, so the parent's transfers are never read.
function taskResultTransfer(
  parentThreadId: ThreadId,
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
) {
  const originalRun = delegatedTaskRun(child, task);
  const resultRunIds = new Set(
    child.runs
      .filter(
        (run) =>
          run.delegatedTaskId === task.id ||
          (originalRun?.delegatedTaskId === undefined && run.delegatedTaskId === undefined),
      )
      .map((run) => run.id),
  );
  if (originalRun !== undefined) resultRunIds.add(originalRun.id);
  return child.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_result" &&
      transfer.sourceThreadId === task.childThreadId &&
      transfer.targetThreadId === parentThreadId &&
      ((transfer.sourcePoint.runId !== undefined && resultRunIds.has(transfer.sourcePoint.runId)) ||
        (transfer.sourcePoint.runId === undefined && originalRun?.delegatedTaskId === undefined)),
  );
}

function pageIncludesTerminalTaskResult(input: {
  readonly parentThreadId: ThreadId;
  readonly items: ReadonlyArray<OrchestratorMcpThreadTimelineItem>;
  readonly task: OrchestrationV2Subagent;
  readonly target: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "contextTransfers" | "messages" | "turnItems" | "providerTurns"
  >;
}): boolean {
  const transfer = taskResultTransfer(input.parentThreadId, input.target, input.task);
  if (transfer === undefined) return false;
  const run =
    transfer.sourcePoint.runId === undefined
      ? delegatedTaskRun(input.target, input.task)
      : input.target.runs.find((run) => run.id === transfer.sourcePoint.runId);
  if (run === undefined || !isTerminalTaskStatus(taskStatusForRun(run))) return false;

  const result = subagentResultForRun(input.target, run);
  if (result.messageId === null && result.turnItemId === null) return false;

  const onPage = (matches: (item: OrchestratorMcpThreadTimelineItem) => boolean) =>
    input.items.some(
      (item) =>
        item.sourceThreadId === input.target.thread.id &&
        matches(item) &&
        item.text !== null &&
        !item.textTruncated,
    );
  // The result ends with the stop reason, so the page shows it only when it has both.
  const notice = subagentStopNotice(input.target, run);
  return (
    onPage(
      (item) =>
        (result.turnItemId !== null && item.itemId === result.turnItemId) ||
        (result.messageId !== null &&
          item.type === "assistant_message" &&
          item.messageId === result.messageId),
    ) &&
    (notice === undefined || onPage((item) => item.itemId === notice.id))
  );
}

function latestTerminalResultRun(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
  awaitingContinuationRun: OrchestrationV2Run | undefined,
): OrchestrationV2Run | undefined {
  const monitorRunIds = monitorUpdateRunIds(projection.messages, projection.runs);
  // A restart-cut run, and each cut run before it in the chain, has no outcome while a
  // continuation is pending, live, or ran to a result.
  const runsById = new Map(projection.runs.map((run) => [run.id, run]));
  const supersededRunIds = new Set<RunId>();
  const supersede = (runId: RunId | undefined) => {
    let id = runId;
    while (id !== undefined && !supersededRunIds.has(id)) {
      supersededRunIds.add(id);
      id = runsById.get(id)?.restartContinuationOfRunId;
    }
  };
  supersede(awaitingContinuationRun?.id);
  for (const run of projection.runs) {
    if (
      !ThreadManagementService.isTerminalRunStatus(run.status) ||
      (run.status !== "rolled_back" && run.startedAt !== null)
    )
      supersede(run.restartContinuationOfRunId);
  }
  return projection.runs
    .filter(
      (run) =>
        ThreadManagementService.isTerminalRunStatus(run.status) &&
        !monitorRunIds.has(run.id) &&
        !supersededRunIds.has(run.id) &&
        run.status !== "rolled_back" &&
        (run.id === delegatedRun?.id || run.startedAt !== null),
    )
    .reduce<OrchestrationV2Run | undefined>(
      (latest, run) => (latest === undefined || runRanAfter(run, latest) ? run : latest),
      undefined,
    );
}

function canExposeTaskRunResult(run: OrchestrationV2Run | undefined): run is OrchestrationV2Run {
  return (
    run !== undefined && run.status !== "rolled_back" && isTerminalTaskStatus(taskStatusForRun(run))
  );
}

function stablePart(value: string): string {
  return encodeURIComponent(value);
}

function stableCommandId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly operation: string;
  readonly index?: number;
}): CommandId {
  return CommandId.make(
    [
      "command",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.operation),
      stablePart(input.requestKey),
      ...(input.index === undefined ? [] : [String(input.index)]),
    ].join(":"),
  );
}

function stableThreadId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly index: number;
}): ThreadId {
  return ThreadId.make(
    [
      "thread",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.requestKey),
      String(input.index),
    ].join(":"),
  );
}

function stableMessageId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly index: number;
}): MessageId {
  return MessageId.make(
    [
      "message",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.requestKey),
      String(input.index),
    ].join(":"),
  );
}

function stableOperationMessageId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly operation: string;
}): MessageId {
  return MessageId.make(
    [
      "message",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.operation),
      stablePart(input.requestKey),
    ].join(":"),
  );
}

function threadTitle(input: {
  readonly parentTitle: string;
  readonly prompt: string | undefined;
  readonly title: string | undefined;
  readonly index: number;
}): string {
  const detail =
    firstLineTitle(input.title) ||
    input.prompt
      ?.trim()
      .split(/[\r\n\u2028\u2029]/, 1)[0]
      ?.trim();
  if (!detail) return placeholderThreadTitle(input.parentTitle, input.index);
  if (detail.length <= 80) return detail;
  const kept: string[] = [];
  let length = 0;
  let next = "";
  for (const { segment } of titleGraphemes.segment(detail)) {
    if (length + segment.length > 77) {
      next = segment;
      break;
    }
    kept.push(segment);
    length += segment.length;
  }
  // Segmenter splits some dependent vowel signs (Myanmar ါ) off their letter; drop the letter too.
  while (kept.length > 0 && /^\p{M}/u.test(next)) next = kept.pop() ?? "";
  return `${kept.join("")}...`;
}

function threadSettlement(
  thread: Pick<OrchestrationV2ThreadShell, "settledOverride" | "settledAt">,
): Pick<OrchestratorMcpThreadListItem, "settled" | "settledAt"> {
  const settled = thread.settledOverride === "settled";
  return {
    settled,
    settledAt: settled && thread.settledAt !== null ? DateTime.formatIso(thread.settledAt) : null,
  };
}

function threadSnooze(
  thread: Parameters<typeof isSnoozed>[0],
  nowMs: number,
): Pick<OrchestratorMcpThreadListItem, "snoozed" | "snoozedUntil"> {
  const snoozed = isSnoozed(thread, nowMs);
  return {
    snoozed,
    snoozedUntil:
      snoozed && thread.snoozedUntil != null ? DateTime.formatIso(thread.snoozedUntil) : null,
  };
}

// Provider-internal links (parentTaskId, providerInstanceId) stay out of agent results.
function threadBackgroundWork(
  thread: Pick<OrchestrationV2ThreadShell, "blockedOnThreadWait" | "pendingBackgroundTasks">,
): Required<Pick<OrchestratorMcpThreadListItem, "blockedOnThreadWait" | "pendingBackgroundTasks">> {
  return {
    blockedOnThreadWait: thread.blockedOnThreadWait === true,
    pendingBackgroundTasks: (thread.pendingBackgroundTasks ?? []).map((task) => ({
      taskId: task.taskId,
      kind: task.kind,
      ...(task.description === undefined ? {} : { description: task.description }),
      ...(task.awaited === undefined ? {} : { awaited: task.awaited }),
      ...(task.kind === "subagent" && task.childThreadId !== undefined
        ? { childThreadId: task.childThreadId }
        : {}),
    })),
  };
}

function threadPullRequests(
  links: OrchestrationV2ThreadShell["pullRequests"],
  includeLinks = true,
): Pick<
  OrchestratorMcpThreadListItem,
  "pullRequests" | "pullRequestCount" | "openPullRequestCount"
> {
  const visible = visibleThreadPullRequests(links ?? []);
  if (!includeLinks) return { pullRequestCount: visible.length };
  const open = visible.filter(
    (link) => link.snapshot?.state !== "merged" && link.snapshot?.state !== "closed",
  );
  return {
    pullRequests: open
      .toSorted(
        (left, right) =>
          Number(right.watch !== undefined) - Number(left.watch !== undefined) ||
          threadPullRequestUpdatedAtMs(right) - threadPullRequestUpdatedAtMs(left),
      )
      .slice(0, THREAD_PULL_REQUEST_PREVIEW_LIMIT)
      .map((link) => ({
        host: normalizeThreadPullRequestKey(link).host,
        repository: link.repository,
        number: link.number,
        url: link.url,
        source: link.source,
        state: link.snapshot?.state ?? null,
        watching: link.watch !== undefined,
        watchStartedAt: link.watch?.startedAt ?? null,
      })),
    pullRequestCount: visible.length,
    openPullRequestCount: open.length,
  };
}

// Awaited background work keeps a thread live after its turn ends, as auto-settle and the sidebar treat it.
function threadStatus(shell: OrchestrationV2ThreadShell): OrchestratorMcpThreadListItem["status"] {
  if (shell.activityRunStatus != null) return shell.activityRunStatus;
  if (shell.status === "failed") return shell.status;
  return backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])
    ? "waiting"
    : shell.status;
}

const LIVE_LISTED_THREAD_STATUSES: ReadonlySet<OrchestratorMcpThreadListItem["status"]> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

function listItemFromShell(
  scope: McpInvocationScope,
  shell: OrchestrationV2ThreadShell,
  nowMs: number,
): OrchestratorMcpThreadListItem {
  return {
    threadId: shell.id,
    projectId: shell.projectId,
    title: shell.title,
    link: threadLinkFor(scope, shell.id, shell.title),
    createdBy: shell.createdBy,
    creationSource: shell.creationSource,
    status: threadStatus(shell),
    latestRunId: shell.latestRunId,
    providerInstanceId: shell.modelSelection.instanceId,
    model: shell.modelSelection.model,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
    linkedPullRequest: shell.linkedPullRequest ?? null,
    ...threadPullRequests(shell.pullRequests),
    ...threadSettlement(shell),
    ...threadSnooze(shell, nowMs),
    pinned: shell.pinnedAt != null,
    ...(scope.threadGroups === true && shell.group ? { group: shell.group } : {}),
    ...threadBackgroundWork(shell),
    waitingForInput: shell.pendingRuntimeRequest !== null,
    parentThreadId: shell.lineage.parentThreadId,
    relationshipToParent: shell.lineage.relationshipToParent,
    ...orchestratorMcpThreadReadOnly(shell),
    ...(shell.delegatedFrom == null ? {} : { delegatedFrom: shell.delegatedFrom }),
    ...(shell.pipeline === undefined ? {} : { pipeline: shell.pipeline }),
    itemCount: shell.visibleItemCount,
    createdAt: DateTime.formatIso(shell.createdAt),
    updatedAt: DateTime.formatIso(shell.updatedAt),
  };
}

function detailActiveRunId(
  shell: OrchestrationV2ThreadShell,
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
): RunId | null {
  if (shell.activeRunId !== null) return shell.activeRunId;
  if (shell.activityRunStatus !== "waiting") return null;
  if (shell.status === "waiting") return shell.latestRunId;
  return (
    projection.runs
      .filter((run) => run.status === "waiting")
      .toSorted((left, right) => right.ordinal - left.ordinal)[0]?.id ?? null
  );
}

function threadDetailPullRequests(
  links: OrchestrationV2ThreadShell["pullRequests"],
  firstPage: boolean,
): Pick<OrchestratorMcpThreadDetail, "pullRequests" | "pullRequestCount" | "openPullRequestCount"> {
  const summary = threadPullRequests(links, firstPage);
  if ((summary.pullRequestCount ?? 0) === 0) return {};
  if (!firstPage || (summary.openPullRequestCount ?? 0) === 0) {
    return { pullRequestCount: summary.pullRequestCount };
  }
  return summary;
}

function threadDetail(
  scope: McpInvocationScope,
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "runtimeRequests" | "providerTurns"
  >,
  runCount: number,
  itemCount: number,
  shell: OrchestrationV2ThreadShell,
  nowMs: number,
  firstPage: boolean,
): OrchestratorMcpThreadDetail {
  const pendingQuestionRequestIds = liveQuestionRequestIds(projection);
  const backgroundWork = threadBackgroundWork(shell);
  const pendingBackgroundTasks = backgroundWork.pendingBackgroundTasks ?? [];
  return {
    threadId: projection.thread.id,
    projectId: projection.thread.projectId,
    title: projection.thread.title,
    link: threadLinkFor(scope, projection.thread.id, projection.thread.title),
    createdBy: projection.thread.createdBy,
    creationSource: projection.thread.creationSource,
    status: threadStatus(shell),
    latestRunId: shell.latestRunId,
    activeRunId: detailActiveRunId(shell, projection),
    providerInstanceId: projection.thread.modelSelection.instanceId,
    model: projection.thread.modelSelection.model,
    runtimeMode: projection.thread.runtimeMode,
    interactionMode: projection.thread.interactionMode,
    linkedPullRequest: projection.thread.linkedPullRequest ?? null,
    ...threadDetailPullRequests(projection.thread.pullRequests, firstPage),
    titleRegeneration:
      projection.thread.titleRegeneration === undefined ||
      projection.thread.titleRegeneration === null
        ? null
        : {
            requestId: projection.thread.titleRegeneration.requestId,
            startedAt: DateTime.formatIso(projection.thread.titleRegeneration.startedAt),
          },
    ...(projection.thread.lastTitleRegeneration == null
      ? {}
      : {
          lastTitleRegeneration: {
            ...projection.thread.lastTitleRegeneration,
            completedAt: DateTime.formatIso(projection.thread.lastTitleRegeneration.completedAt),
          },
        }),
    branch: projection.thread.branch,
    worktreePath: projection.thread.worktreePath,
    parentThreadId: projection.thread.lineage.parentThreadId,
    relationshipToParent: projection.thread.lineage.relationshipToParent,
    ...orchestratorMcpThreadReadOnly(projection.thread),
    ...(projection.thread.delegatedFrom == null
      ? {}
      : { delegatedFrom: projection.thread.delegatedFrom }),
    ...(projection.thread.pipeline === undefined ? {} : { pipeline: projection.thread.pipeline }),
    runCount,
    itemCount,
    pendingRequestCount: projection.runtimeRequests.filter(
      (request) => request.status === "pending",
    ).length,
    ...(pendingQuestionRequestIds.length === 0 ? {} : { pendingQuestionRequestIds }),
    archived: projection.thread.archivedAt !== null,
    ...threadSettlement(projection.thread),
    ...threadSnooze(shell, nowMs),
    ...(shell.pinnedAt != null ? { pinned: true } : {}),
    ...(scope.threadGroups === true && shell.group ? { group: shell.group } : {}),
    ...(backgroundWork.blockedOnThreadWait ? { blockedOnThreadWait: true } : {}),
    ...(pendingBackgroundTasks.length === 0 ? {} : { pendingBackgroundTasks }),
    createdAt: DateTime.formatIso(projection.thread.createdAt),
    updatedAt: DateTime.formatIso(projection.thread.updatedAt),
  };
}

function runExecutedModel(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns">,
  run: Pick<OrchestrationV2Run, "activeAttemptId"> | undefined,
): string | null {
  return run === undefined
    ? null
    : (latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId)?.model ?? null);
}

function threadRun(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns">,
  run: OrchestrationV2Run,
): OrchestratorMcpThreadRun {
  const executedModel = runExecutedModel(projection, run);
  return {
    runId: run.id,
    ordinal: run.ordinal,
    status: run.status,
    providerInstanceId: run.modelSelection.instanceId,
    model: run.modelSelection.model,
    ...(executedModel === null ? {} : { executedModel }),
    requestedAt: DateTime.formatIso(run.requestedAt),
    startedAt: run.startedAt === null ? null : DateTime.formatIso(run.startedAt),
    completedAt: run.completedAt === null ? null : DateTime.formatIso(run.completedAt),
  };
}

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

// Thread reads show a webhook's signing secret as withheld.

const asRecord = (value: unknown) =>
  typeof value === "object" && value !== null ? (value as Readonly<Record<string, unknown>>) : null;

function withoutWebhookSigningSecret(toolInput: unknown): unknown {
  const input = asRecord(toolInput);
  const schedule = asRecord(input?.schedule);
  const signature = asRecord(schedule?.signature);
  if (typeof signature?.secret !== "string") return toolInput;
  return { ...input, schedule: { ...schedule, signature: { ...signature, secret: WITHHELD } } };
}

function turnItemText(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "notification":
      return [item.summary, item.detail].filter((part) => part !== undefined).join("\n");
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return item.text;
    case "proposed_plan":
      return item.markdown;
    case "todo_list":
      return [item.explanation, ...item.steps.map((step) => `[${step.status}] ${step.text}`)]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "user_input_request": {
      if (item.questionAnswer === undefined) return jsonText(item.questions);
      const attachmentsByQuestionId = Object.fromEntries(
        Object.entries(item.questionAnswer.attachmentsByQuestionId).flatMap(
          ([questionId, attachments]) =>
            attachments === undefined || attachments.length === 0
              ? []
              : [
                  [
                    questionId,
                    attachments.map(({ type, id, name, mimeType, sizeBytes }) => ({
                      type,
                      id,
                      name,
                      mimeType,
                      sizeBytes,
                    })),
                  ],
                ],
        ),
      );
      return jsonText({
        answers: item.questionAnswer.answers,
        ...(Object.keys(attachmentsByQuestionId).length === 0 ? {} : { attachmentsByQuestionId }),
        questions: item.questions,
      });
    }
    case "file_change":
      return [
        item.fileName,
        item.additions === undefined && item.deletions === undefined
          ? undefined
          : `+${item.additions ?? 0} -${item.deletions ?? 0}`,
        item.diffStr ?? item.newStr,
      ]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "command_execution":
      return [`$ ${item.input}`, item.output]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "file_search":
      return jsonText({ pattern: item.pattern, results: item.results });
    case "web_search":
      return jsonText({ patterns: item.patterns, results: item.results });
    case "approval_request":
      return [item.prompt ?? item.requestKind, item.reason]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "checkpoint":
      return jsonText(item.files);
    case "run_interrupt_request":
    case "run_interrupt_result":
    case "system_notice":
      return item.message;
    case "error":
      return item.failure.message;
    case "compaction":
      return item.summary ?? null;
    case "handoff":
      return item.summary ?? `${item.strategy} handoff to ${item.toProviderInstanceId}`;
    case "fork":
      return `Forked to thread ${item.targetThreadId}.`;
    case "thread_created":
      return `Created thread ${item.targetThreadId} with ${item.targetProviderInstanceId} (${item.targetModel}).`;
    case "secret_request":
      return `Asked the user for ${item.label}: ${item.secretStatus}.`;
    case "voice_consent_request":
      return `Asked the user to let the agent speak out loud: ${item.voiceStatus}.`;
    case "feedback_request":
      return `Asked the user to approve a ${item.preview.kind} report about ${item.preview.subject} for the T3 team: ${item.feedbackStatus}.`;
    case "handoff_request":
      return `Asked the user to move this thread${item.label === undefined ? "" : ` to ${item.label}`}: ${
        item.failure === undefined
          ? `${item.handoffStatus}.`
          : `${item.handoffStatus}, but the move failed: ${item.failure}`
      }`;
    case "link_request":
      return item.linkStatus === "linked"
        ? `Linked ${item.linkedLabel ?? item.url ?? "an environment"} (${item.linkedAccess}).`
        : `Asked the user to link ${item.url ?? "an environment"}: ${item.linkStatus}.`;
    case "subagent":
      return item.result ?? item.progress ?? item.prompt;
    case "dynamic_tool":
      return jsonText({
        toolName: item.toolName,
        input: withoutWebhookSigningSecret(item.input),
        output: item.output,
      });
  }
}

/** A cut inside a surrogate pair would leave half an emoji on each page. */
function textPageEnd(text: string | null, offset: number, maxChars: number): number {
  const end = offset + maxChars;
  if (text === null || end >= text.length) return end;
  const last = text.charCodeAt(end - 1);
  if (last < 0xd800 || last > 0xdbff) return end;
  return end - 1 > offset ? end - 1 : end + 1;
}

function textPageStart(text: string | null, offset: number): number {
  if (text === null || offset <= 0 || offset >= text.length) return offset;
  const code = text.charCodeAt(offset);
  const prev = text.charCodeAt(offset - 1);
  return code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff ? offset - 1 : offset;
}

function timelineItem(input: {
  readonly row: OrchestrationV2ThreadProjection["visibleTurnItems"][number];
  readonly maxChars: number;
  readonly textOffset?: number;
  readonly messagesByThreadId: ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection["messages"]>;
}): OrchestratorMcpThreadTimelineItem {
  const itemText = turnItemText(input.row.item);
  const text = itemText === null ? null : withoutWebhookUrlToken(itemText);
  const offset = textPageStart(text, input.textOffset ?? 0);
  const end = textPageEnd(text, offset, input.maxChars);
  const textTruncated = text !== null && text.length > end;
  const messageId =
    input.row.item.type === "user_message" || input.row.item.type === "assistant_message"
      ? input.row.item.messageId
      : null;
  const message =
    messageId === null
      ? undefined
      : input.messagesByThreadId
          .get(input.row.sourceThreadId)
          ?.find((candidate) => candidate.id === messageId);
  return {
    position: input.row.position,
    visibility: input.row.visibility,
    sourceThreadId: input.row.sourceThreadId,
    itemId: input.row.sourceItemId,
    ...(input.row.item.type === "subagent" ? { subagentId: input.row.item.subagentId } : {}),
    runId: input.row.item.runId,
    messageId,
    createdBy:
      message === undefined ? null : idleCompactionOf(message) ? "system" : message.createdBy,
    creationSource: message?.creationSource ?? null,
    ...(message?.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
    type: input.row.item.type,
    status: input.row.item.status,
    title: input.row.item.title,
    text: text === null ? null : text.slice(offset, end),
    textTruncated,
    ...(textTruncated ? { nextTextOffset: end } : {}),
    updatedAt: DateTime.formatIso(input.row.item.updatedAt),
  };
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

/** The longest prefix length in [low, high] that `fits`, or `low - 1`. */
function longestFitting(low: number, high: number, fits: (length: number) => boolean): number {
  let best = low - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (fits(mid)) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

/** The item with its text cut, and an oversized title too, until its JSON fits `maxBytes`. */
function timelineItemWithin(
  input: Parameters<typeof timelineItem>[0],
  maxBytes: number,
): OrchestratorMcpThreadTimelineItem {
  const longestText = (title: string | null) => {
    const withText = (maxChars: number) => ({ ...timelineItem({ ...input, maxChars }), title });
    const chars = longestFitting(2, input.maxChars - 1, (n) => jsonBytes(withText(n)) <= maxBytes);
    return withText(Math.max(chars, 1));
  };
  const item = longestText(input.row.item.title);
  const title = item.title;
  if (title === null || jsonBytes(item) <= maxBytes) return item;
  // Half the budget for the title keeps `textOffset` pages of the text useful.
  const cutTitle = (chars: number) =>
    title.slice(0, chars === 0 ? 0 : textPageEnd(title, 0, chars));
  const titleChars = longestFitting(
    1,
    title.length - 1,
    (n) => jsonBytes({ ...item, title: cutTitle(n) }) <= maxBytes / 2,
  );
  return longestText(cutTitle(Math.max(titleChars, 0)));
}

/**
 * The items, read from the end the caller pages toward, whose result fits
 * THREAD_READ_RESULT_MAX_BYTES; `start` is the first kept index. Never empty for a non-empty page.
 */
function timelineItemsWithinBudget(
  envelope: Omit<OrchestratorMcpThreadReadResult, "items">,
  inputs: ReadonlyArray<Parameters<typeof timelineItem>[0]>,
  newestFirst: boolean,
): { readonly items: Array<OrchestratorMcpThreadTimelineItem>; readonly start: number } {
  // An oversized envelope (say, a huge thread title) must not starve items to one char per read.
  const budget = Math.max(
    THREAD_READ_RESULT_MAX_BYTES - jsonBytes({ ...envelope, items: [] }),
    THREAD_READ_RESULT_MAX_BYTES / 2,
  );
  const items: Array<OrchestratorMcpThreadTimelineItem> = [];
  let bytes = 0;
  for (const input of newestFirst ? inputs.toReversed() : inputs) {
    const item = timelineItem(input);
    bytes += jsonBytes(item) + (items.length === 0 ? 0 : 1);
    if (bytes <= budget) {
      items.push(item);
      continue;
    }
    if (items.length === 0) items.push(timelineItemWithin(input, budget));
    break;
  }
  return newestFirst
    ? { items: items.toReversed(), start: inputs.length - items.length }
    : { items, start: 0 };
}

const make = Effect.gen(function* () {
  const observe = yield* HistoryReads.HistoryReads;
  const random = yield* SecureRandom.SecureRandom;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const hostAdmission = yield* Effect.serviceOption(HostAdmission.HostAdmission);
  // A turn blocked in a wait must not hold a slot, or a parent waiting on its queued child deadlocks.
  const freeingSlot =
    (callerThreadId: ThreadId | undefined) =>
    <A, E, R>(wait: Effect.Effect<A, E, R>) =>
      hostAdmission._tag === "Some" && callerThreadId !== undefined
        ? Effect.acquireUseRelease(
            hostAdmission.value.threadWaitStarted(callerThreadId),
            () => wait,
            () => hostAdmission.value.threadWaitEnded(callerThreadId),
          )
        : wait;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const pipelines = yield* PipelineService.PipelineService;
  const projects = yield* ProjectService.ProjectService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const remoteDelegation = yield* RemoteDelegation.RemoteDelegation;

  const requireProject = (projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      Effect.mapError((error) =>
        failure("orchestration_error", `Unable to read project ${projectId}: ${error.message}`),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(failure("invalid_request", `Project ${projectId} was not found.`)),
          onSome: Effect.succeed,
        }),
      ),
    );

  const projectDefaultModelSelection = Effect.fn(
    "OrchestratorMcpService.projectDefaultModelSelection",
  )(function* (project: Effect.Success<ReturnType<typeof requireProject>>) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
    );
    const selection = resolveProjectSettings(settings, project.id, project).settings
      .defaultModelSelection;
    if (selection === null)
      return yield* failure(
        "invalid_request",
        `Project ${project.id} has no default model, so this caller cannot pick one for it.`,
      );
    return selection;
  });
  const secretRequests = yield* SecretRequests.SecretRequests;

  const requireCapability = (scope: McpInvocationScope) =>
    scope.capabilities.has("orchestration")
      ? Effect.void
      : Effect.fail(
          failure(
            "capability_denied",
            "This MCP credential does not grant orchestration capabilities.",
          ),
        );

  const loadThreadRecords = <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) =>
    threadManagement
      .getThreadRecords(threadId, fields, filter)
      .pipe(
        Effect.mapError((error) =>
          failure(
            "orchestration_error",
            `Unable to read thread ${threadId}: ${errorMessage(error)}`,
          ),
        ),
      );

  // Runs on every MCP call, and long threads hold thousands of records; callers need only active runs.
  const loadCallerRecords = <K extends "runs">(threadId: ThreadId, fields: ReadonlyArray<K>) =>
    loadThreadRecords(threadId, fields, {
      runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
    });

  // A dispatcher thread holds thousands of tasks, each with its full prompt; read only the ones named.
  const loadTasks = (threadId: ThreadId, taskIds: ReadonlyArray<NodeId>) =>
    threadManagement.getThreadRecords(threadId, ["subagents"], { subagentIds: taskIds }).pipe(
      Effect.map(({ subagents }) => subagents),
      Effect.mapError((error) =>
        failure("orchestration_error", `Unable to read thread ${threadId}: ${errorMessage(error)}`),
      ),
    );

  const loadCaller = Effect.fn("OrchestratorMcpService.loadCaller")(function* <K extends "runs">(
    scope: McpInvocationScope,
    fields: ReadonlyArray<K>,
  ) {
    yield* requireCapability(scope);
    if (scope.thread === undefined) {
      return {
        parent: undefined,
        limits: clientModeCeiling(scope.client),
      } as const;
    }
    const parent = yield* loadCallerRecords(scope.thread.threadId, fields);
    return {
      parent,
      limits: {
        runtimeMode: parent.thread.runtimeMode,
        interactionMode: parent.thread.interactionMode,
      },
    } as const;
  });

  const loadThreadCaller = Effect.fn("OrchestratorMcpService.loadThreadCaller")(function* (
    scope: McpInvocationScope,
    operation: string,
  ) {
    yield* requireCapability(scope);
    const threadScope = yield* requireThreadScope(scope, operation);
    const parent = yield* loadCallerRecords(threadScope.thread.threadId, ["runs"]);
    return { scope: threadScope, parent } as const;
  });

  const resolveProjectTarget = (
    parent: Pick<OrchestrationV2ThreadProjection, "thread"> | undefined,
    projectId: ProjectId | undefined,
    missingMessage = "Pass projectId: this MCP client is not running inside a T3 thread.",
  ) =>
    projectId !== undefined
      ? Effect.succeed(projectId)
      : parent !== undefined
        ? Effect.succeed(parent.thread.projectId)
        : Effect.fail(failure("target_required", missingMessage));

  const loadTargetThread = Effect.fn("OrchestratorMcpService.loadTargetThread")(function* (
    scope: McpInvocationScope,
    threadId: ThreadId,
  ) {
    const shell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.mapError(threadManagementFailure));
    if (shell === null || shell.deletedAt !== null) {
      return yield* threadNotFound(
        threadManagement,
        scope,
        threadId,
        `Thread ${threadId} was not found.`,
      );
    }
    // Keeps legacy import and project validation; callers read only the thread row.
    return yield* threadManagement
      .getProjectThreadRecords({ projectId: shell.projectId, threadId }, [])
      .pipe(Effect.mapError(threadManagementFailure));
  });

  const loadScopedThread = Effect.fn("OrchestratorMcpService.loadScopedThread")(function* <
    K extends "runs",
  >(scope: McpInvocationScope, threadId: ThreadId, callerFields: ReadonlyArray<K>) {
    const caller = yield* loadCaller(scope, callerFields);
    // Only the thread row: the caller's own record holds just its active runs.
    const target: Pick<OrchestrationV2ThreadProjection, "thread"> =
      caller.parent !== undefined && threadId === caller.parent.thread.id
        ? caller.parent
        : yield* loadTargetThread(scope, threadId);
    return { ...caller, target } as const;
  });

  /** Cross-thread writes require a live caller run; stale session credentials cannot authorize them. */
  const assertLiveCallerForOtherThread = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined,
    target: Pick<OrchestrationV2ThreadProjection, "thread">,
  ) =>
    parent === undefined || target.thread.id === parent.thread.id
      ? Effect.void
      : assertLiveCaller(scope, parent);

  const assertLiveCallerForOtherProject = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined,
    projectId: ProjectId,
  ) =>
    parent === undefined || projectId === parent.thread.projectId
      ? Effect.void
      : assertLiveCaller(scope, parent);

  const assertLiveCaller = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  ) => {
    const notActive = failure(
      "parent_not_active",
      "The calling provider no longer owns an active thread run.",
    );
    const activeRun = ThreadManagementService.latestActiveRun(parent);
    if (parent.thread.archivedAt === null && activeRun === undefined) {
      // Decide from this one fresh snapshot: a run may have started since `parent` was read.
      return threadManagement.getThreadShell(parent.thread.id).pipe(
        Effect.mapError(threadManagementFailure),
        Effect.flatMap((shell) =>
          isLiveCallerShell(shell, scope.thread?.providerInstanceId)
            ? Effect.void
            : Effect.fail(notActive),
        ),
      );
    }
    return parent.thread.archivedAt !== null ||
      activeRun === undefined ||
      activeRun.providerInstanceId !== scope.thread?.providerInstanceId
      ? Effect.fail(notActive)
      : Effect.void;
  };

  // A background subagent keeps calling tools after the run that started it settles. Its
  // delegations join that latest run, whose completion cohort wakes the thread once they finish.
  const backgroundSubagentRun = Effect.fn("OrchestratorMcpService.backgroundSubagentRun")(
    function* (scope: McpInvocationScope, threadId: ThreadId) {
      const shell = yield* threadManagement
        .getThreadShell(threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      if (
        shell?.activeRunId !== null ||
        shell.latestRunId === null ||
        !isLiveCallerShell(shell, scope.thread?.providerInstanceId)
      ) {
        return undefined;
      }
      const { runs } = yield* loadThreadRecords(threadId, ["runs"], {
        runIds: [shell.latestRunId],
      });
      return runs[0];
    },
  );

  const loadReadableThread = Effect.fn("OrchestratorMcpService.loadReadableThread")(function* (
    scope: McpInvocationScope,
    threadId: ThreadId,
    runLimit: number,
  ) {
    const { parent } = yield* loadCaller(scope, []);
    const exactShell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.mapError(threadManagementFailure));
    const candidate = exactShell === null ? readableDelegatedTaskId(threadId) : null;
    const shell =
      candidate === null
        ? exactShell
        : yield* threadManagement
            .getThreadShell(candidate)
            .pipe(Effect.mapError(threadManagementFailure));
    if (shell === null || shell.deletedAt !== null) {
      return yield* threadNotFound(
        threadManagement,
        scope,
        threadId,
        `Thread ${threadId} is no longer available.`,
      );
    }
    const input = { projectId: shell.projectId, threadId: shell.id };
    // Acknowledging a caller's child-task result matches it against every run and transfer.
    if (
      parent !== undefined &&
      shell.lineage.parentThreadId === parent.thread.id &&
      shell.lineage.relationshipToParent === "subagent"
    ) {
      const target = yield* threadManagement
        .getProjectThreadRecords(input, [
          "runs",
          "providerTurns",
          "runtimeRequests",
          "contextTransfers",
        ])
        .pipe(Effect.mapError(threadManagementFailure));
      return { parent, target, shell, runCount: target.runs.length } as const;
    }
    // Long threads hold thousands of runs; the read shows only the recent and active ones.
    const [records, runCount] = yield* Effect.all([
      threadManagement.getProjectThreadRecords(input, ["runs", "runtimeRequests"], {
        latestRunLimit: runLimit,
        runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
        runtimeRequestStatuses: ["pending"],
      }),
      threadManagement.getRunCount(shell.id),
    ]).pipe(Effect.mapError(threadManagementFailure));
    const { providerTurns } =
      records.runs.length === 0
        ? { providerTurns: [] }
        : yield* threadManagement
            .getProjectThreadRecords(input, ["providerTurns"], {
              providerTurnAttemptIds: records.runs.flatMap((run) => run.activeAttemptId ?? []),
            })
            .pipe(Effect.mapError(threadManagementFailure));
    const target = { ...records, providerTurns, contextTransfers: [] };
    return { parent, target, shell, runCount } as const;
  });

  const loadProviders = providerRegistry.getProviders;

  /** The folder the composer's model picker scans for this thread. */
  const parentWorkspaceCwd = (parent: Pick<OrchestrationV2ThreadProjection, "thread">) =>
    parent.thread.worktreePath
      ? Effect.succeed(parent.thread.worktreePath)
      : projects.getById(parent.thread.projectId).pipe(
          Effect.map((project) =>
            Option.getOrUndefined(Option.map(project, ({ workspaceRoot }) => workspaceRoot)),
          ),
          Effect.orElseSucceed(() => undefined),
        );

  const scanWorkspace = (instanceId: ServerProvider["instanceId"], cwd: string, fresh = false) =>
    projects
      .workspaceScanDirectory(cwd)
      .pipe(
        Effect.flatMap((scanCwd) =>
          providerRegistry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd, fresh }),
        ),
      );

  const loadOrchestrationCapableInstanceIds = () =>
    providerAdapters.list().pipe(Effect.map((instanceIds) => new Set(instanceIds)));

  /** Background agents miss foreground-only health probes; re-probe once before refusing. */
  const assertTargetEnabledForProject = (
    parent: Pick<OrchestrationV2ThreadProjection, "thread">,
    commandId: CommandId,
    target: ResolvedTarget,
  ) =>
    threadManagement
      .assertProviderInstanceEnabled({
        projectId: parent.thread.projectId,
        commandId,
        instanceId: target.modelSelection.instanceId,
      })
      .pipe(Effect.mapError(threadManagementFailure));

  const resolveTargetRechecking = (
    input: Parameters<typeof resolveTarget>[0] & { readonly cwd: string | undefined },
  ) => {
    const instanceId =
      input.target?.providerInstanceId ??
      (input.target?.driverKind === undefined
        ? input.parent.thread.modelSelection.instanceId
        : undefined);
    const resolved = resolveTarget({
      ...input,
      providers: withWorkspaceModels(input.providers, input.cwd),
    });
    if (instanceId === undefined) return resolved;
    return resolved.pipe(
      Effect.catchIf(
        (error) => error.code === "provider_unavailable" || error.code === "model_unavailable",
        () =>
          (input.cwd === undefined
            ? providerRegistry.refreshInstance(instanceId)
            : providerRegistry
                .refreshInstance(instanceId)
                .pipe(Effect.andThen(scanWorkspace(instanceId, input.cwd)))
          ).pipe(
            Effect.flatMap((providers) =>
              resolveTarget({ ...input, providers: withWorkspaceModels(providers, input.cwd) }),
            ),
          ),
      ),
    );
  };

  /**
   * The user's top starred model on this instance, else their top visible model. With every model
   * hidden it falls back to the provider's first model, as before, rather than refusing the call.
   */
  const instanceDefaultModel = Effect.fn("OrchestratorMcpService.instanceDefaultModel")(function* (
    provider: ServerProvider,
  ) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
    );
    const starred = new Set(
      (settings.favorites ?? [])
        .filter((favorite) => favorite.provider === provider.instanceId)
        .map((favorite) => resolveModelFavoriteSlug([provider], favorite)),
    );
    const models = visibleModels(
      provider,
      settings.providerModelPreferences?.[provider.instanceId],
    );
    return (models.find((model) => starred.has(model.slug)) ?? models[0] ?? provider.models[0])
      ?.slug;
  });

  const resolveTarget = Effect.fn("OrchestratorMcpService.resolveTarget")(function* (input: {
    readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
    readonly target: OrchestratorMcpTarget | undefined;
    readonly providers: ReadonlyArray<ServerProvider>;
    /** Receipt replays bypass current settings because they start no work. Dispatch must reuse the checked command ID. */
    readonly skipProjectEnablementFilter?: boolean;
    /** A retry replays its accepted command; refusing it here would lose that replay. */
    readonly skipAgentModeRefusal?: boolean;
  }): Effect.fn.Return<ResolvedTarget, OrchestratorMcpFailure> {
    const requestedInstanceId = input.target?.providerInstanceId;
    const requestedDriver = input.target?.driverKind;
    const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
    let instanceId = requestedInstanceId;

    if (instanceId === undefined && requestedDriver !== undefined) {
      const candidates = input.providers.filter(
        (provider) =>
          provider.driver === requestedDriver &&
          orchestrationCapableInstanceIds.has(provider.instanceId),
      );
      if (candidates.length === 0) {
        return yield* failure(
          "provider_unavailable",
          `No V2 provider adapter is registered for driver ${requestedDriver}.`,
        );
      }
      const healthyCandidates = candidates.filter(
        (candidate) => providerConstraints(candidate, true).length === 0,
      );
      const inheritedCandidate = healthyCandidates.find(
        (candidate) => candidate.instanceId === input.parent.thread.modelSelection.instanceId,
      );
      const orderedCandidates = [
        ...(inheritedCandidate === undefined ? [] : [inheritedCandidate]),
        ...healthyCandidates.filter((candidate) => candidate !== inheritedCandidate),
      ];
      for (const candidate of orderedCandidates) {
        const enabledForProject =
          input.skipProjectEnablementFilter === true ||
          (yield* threadManagement.isProviderInstanceEnabledForProject({
            projectId: input.parent.thread.projectId,
            instanceId: candidate.instanceId,
          }));
        if (enabledForProject) {
          instanceId = candidate.instanceId;
          break;
        }
      }
      if (instanceId === undefined) {
        return yield* failure(
          "provider_unavailable",
          healthyCandidates.length === 0
            ? `No available V2 provider instance for driver ${requestedDriver}.`
            : `No instance of driver ${requestedDriver} is enabled for this project.`,
        );
      }
    }
    instanceId ??= input.parent.thread.modelSelection.instanceId;

    const provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
    if (provider === undefined) {
      return yield* failure(
        "provider_unavailable",
        `Provider instance ${instanceId} is not registered.`,
      );
    }
    if (requestedDriver !== undefined && provider.driver !== requestedDriver) {
      return yield* failure(
        "invalid_request",
        `Provider instance ${instanceId} uses driver ${provider.driver}, not ${requestedDriver}.`,
      );
    }
    const constraints = providerConstraints(
      provider,
      orchestrationCapableInstanceIds.has(provider.instanceId),
    );
    if (constraints.length > 0) {
      return yield* failure(
        "provider_unavailable",
        `Provider ${instanceId} cannot run a child task: ${constraints.join(" ")}`,
      );
    }

    const inheritedSelection = input.parent.thread.modelSelection;
    const requestedModel = input.target?.model;
    const antigravityTarget =
      requestedModel === undefined ? undefined : antigravitySuffixedModel(provider, requestedModel);
    const model =
      antigravityTarget?.model ??
      requestedModel ??
      (instanceId === inheritedSelection.instanceId
        ? inheritedSelection.model
        : input.skipProjectEnablementFilter === true
          ? // A retry only replays its accepted command, so it resolves as before preferences.
            provider.models[0]?.slug
          : yield* instanceDefaultModel(provider));
    if (model === undefined) {
      return yield* failure(
        "model_unavailable",
        `Provider ${instanceId} has no model available for inheritance.`,
      );
    }
    const optionCatalogModel =
      requestedModel === undefined
        ? undefined
        : modelCatalogSwitchedByOptions(provider, model, input.target?.options);
    if (requestedModel !== undefined && optionCatalogModel === undefined) {
      yield* requireAdvertisedModel(provider, model);
    }
    const advertised = advertisedModel(provider, model);
    const descriptors = (advertised ?? optionCatalogModel)?.capabilities?.optionDescriptors;
    const validatedOptions = validateModelOptions(
      provider,
      model,
      input.target?.options,
      optionCatalogModel,
    );
    // A retry only replays its accepted command; options it can no longer validate must not refuse it.
    const requestedOptions = yield* input.skipAgentModeRefusal === true
      ? validatedOptions.pipe(Effect.orElseSucceed(() => undefined))
      : validatedOptions;
    if (input.skipAgentModeRefusal !== true) {
      yield* refuseAgentModePick({
        callerRuntimeMode: input.parent.thread.runtimeMode,
        picked: requestedOptions,
        descriptors: descriptors ?? [],
        held:
          instanceId === input.parent.thread.modelSelection.instanceId
            ? input.parent.thread.modelSelection.options
            : undefined,
      });
    }

    const inheritsOptions =
      instanceId === inheritedSelection.instanceId &&
      (advertised?.slug ?? model) ===
        (advertisedModel(provider, inheritedSelection.model)?.slug ?? inheritedSelection.model);
    let options = inheritsOptions
      ? knownOptions(
          withLegacyUltracodeEffort(descriptors, inheritedSelection.options),
          descriptors,
        )
      : undefined;
    if (requestedOptions !== undefined || antigravityTarget !== undefined) {
      const selections = new Map(
        (requestedOptions?.length === 0 ? [] : (options ?? [])).map((selection) => [
          selection.id,
          selection,
        ]),
      );
      if (antigravityTarget !== undefined && requestedOptions?.length !== 0) {
        selections.set(antigravityTarget.thinking.id, antigravityTarget.thinking);
      }
      for (const selection of requestedOptions ?? []) {
        selections.set(selection.id, selection);
      }
      options = [...selections.values()];
    }
    return {
      modelSelection: { instanceId, model, ...(options === undefined ? {} : { options }) },
      supportedRuntimeModes: provider.supportedRuntimeModes,
    };
  });

  const requestKey = (clientRequestId: string | undefined): Effect.Effect<string> =>
    clientRequestId === undefined ? random.uuidV4() : Effect.succeed(clientRequestId);

  const taskNotFound = Effect.fn("OrchestratorMcpService.taskNotFound")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
  ): Effect.fn.Return<never, OrchestratorMcpFailure> {
    const owner = yield* threadManagement
      .findAppOwnedTaskThreadId(taskId)
      .pipe(Effect.mapError(threadManagementFailure));
    if (owner !== null && owner !== scope.thread.threadId) {
      return yield* failure(
        "task_not_found",
        `Delegated task ${taskId} belongs to thread ${owner}, not thread ${scope.thread.threadId}. ` +
          "Only the thread that delegated a task can check or cancel it.",
      );
    }
    const { subagents } = yield* loadThreadRecords(scope.thread.threadId, ["subagents"], {
      omitSettledSubagents: true,
    });
    const open = subagents.filter(
      (task) =>
        task.origin === "app_owned" &&
        (task.childThreadId !== null || task.remoteChild !== undefined),
    );
    const listed = open
      .slice(0, MAX_LISTED_TASKS)
      .map((task) => (task.title ? `${task.id} (${task.title})` : task.id))
      .join(", ");
    const more =
      open.length > MAX_LISTED_TASKS ? `, and ${open.length - MAX_LISTED_TASKS} more` : "";
    return yield* failure(
      "task_not_found",
      `No delegated task with id ${taskId} exists on thread ${scope.thread.threadId}. ` +
        (open.length === 0
          ? "This thread has no open delegated tasks."
          : `Open delegated tasks on this thread: ${listed}${more}.`),
    );
  });

  const readTask = Effect.fn("OrchestratorMcpService.readTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    waitTimedOut = false,
    acknowledgeTerminal = false,
    acknowledgementOperation = "task-status-acknowledge",
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    yield* requireCapability(scope);
    const task = (yield* loadTasks(scope.thread.threadId, [taskId])).find(
      (candidate) =>
        candidate.id === taskId &&
        candidate.origin === "app_owned" &&
        candidate.threadId === scope.thread.threadId,
    );
    if (task === undefined || (task.childThreadId === null && task.remoteChild === undefined)) {
      return yield* taskNotFound(scope, taskId);
    }
    if (task.childThreadId === null) {
      return yield* readRemoteTask(scope, task, waitTimedOut, acknowledgeTerminal);
    }
    const childControls = yield* threadManagement
      .getThreadRecords(
        task.childThreadId,
        [
          "runs",
          "messages",
          "contextTransfers",
          "subagents",
          "providerThreads",
          "providerTurns",
          "runtimeRequests",
          "nodes",
        ],
        // Progress reads only active or undelivered tasks under the child.
        { messageRoles: ["user"], omitSettledLeafNodes: true, omitSettledSubagents: true },
      )
      .pipe(Effect.mapError(threadManagementFailure));
    const childRun = delegatedTaskRun(childControls, task);
    const progress = delegatedTaskProgress(childControls, {
      unsettled: task.result === null && task.cancelledRunId === undefined,
    });
    const followupRuns =
      childRun?.delegatedTaskId === task.id ? delegatedTaskRuns(childControls, task.id) : undefined;
    const taskResultRun =
      followupRuns === undefined ? progress.resultRun : delegatedTaskResultRun(followupRuns);
    const taskWorkState =
      followupRuns === undefined
        ? progress.state
        : !isTerminalTaskStatus(taskStatusForRun(taskResultRun))
          ? "working"
          : delegatedTaskAwaitsWork(followupRuns, childControls)
            ? "waiting_for_children"
            : "result_available";
    const heldForRestart =
      task.result === null &&
      taskWorkState === "result_available" &&
      (yield* threadManagement
        .delegatedTaskResultPending(task.childThreadId, childRun?.delegatedTaskId)
        .pipe(Effect.mapError(threadManagementFailure)));
    const terminalRun = latestTerminalResultRun(
      childControls,
      childRun,
      heldForRestart ? taskResultRun : undefined,
    );
    const workState =
      task.result !== null ? "result_available" : heldForRestart ? "working" : taskWorkState;
    const runStatus = taskStatusForRun(taskResultRun ?? childRun);
    const status =
      task.result !== null
        ? taskStatusForRun(
            task.status === "completed" ||
              task.status === "failed" ||
              task.status === "cancelled" ||
              task.status === "interrupted"
              ? { status: task.status }
              : childRun,
          )
        : workState === "result_available"
          ? // A cancelled task's finished turn settles it as interrupted.
            task.cancelledRunId !== undefined && runStatus === "completed"
            ? "interrupted"
            : runStatus
          : runStatus === "queued" || runStatus === "starting"
            ? runStatus
            : "running";
    // Fetch assistant transcript records only when deriving an unstored result or a distinct follow-up summary.
    const summaryRun =
      task.result === null && isTerminalTaskStatus(status) ? taskResultRun : undefined;
    const latestSummaryRun =
      canExposeTaskRunResult(terminalRun) &&
      terminalRun.id !== childRun?.id &&
      terminalRun.id !== summaryRun?.id
        ? terminalRun
        : undefined;
    const runsNeedingText = [summaryRun, latestSummaryRun].filter(
      (run): run is OrchestrationV2Run => run !== undefined,
    );
    // Only the task's own result looks back for its report, and only among its own runs.
    const reportRuns =
      task.result === null &&
      taskResultRun !== undefined &&
      runsNeedingText.some((run) => run.id === taskResultRun.id)
        ? delegatedTaskReportRuns(childControls, taskResultRun)
        : [];
    const resultRunIds = [...new Set([...runsNeedingText, ...reportRuns].map((run) => run.id))];
    const resultRecords =
      resultRunIds.length === 0
        ? { messages: [], turnItems: [] }
        : yield* threadManagement
            .getThreadRecords(task.childThreadId, ["messages", "turnItems"], {
              messageRoles: ["assistant"],
              messageRunIds: resultRunIds,
              turnItemRunIds: resultRunIds,
              turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
            })
            .pipe(Effect.mapError(threadManagementFailure));
    const resultText = (run: OrchestrationV2Run) =>
      subagentResultForRun(
        {
          providerTurns: childControls.providerTurns,
          messages: [...childControls.messages, ...resultRecords.messages],
          turnItems: resultRecords.turnItems,
          runs: run.id === taskResultRun?.id ? reportRuns : [],
        },
        run,
      ).text;
    const derivedResult = summaryRun === undefined ? task.result : resultText(summaryRun);
    const latestTerminalSummary =
      latestSummaryRun === undefined ? null : resultText(latestSummaryRun);
    const resultTransfers = childControls.contextTransfers.filter(
      (transfer) =>
        transfer.type === "subagent_result" &&
        transfer.sourceThreadId === task.childThreadId &&
        transfer.targetThreadId === scope.thread.threadId,
    );
    const resultTransferForRun = (run: OrchestrationV2Run | undefined) =>
      !canExposeTaskRunResult(run)
        ? null
        : (resultTransfers.find((transfer) => transfer.sourcePoint.runId === run.id) ??
          (run.id === childRun?.id
            ? resultTransfers.find((transfer) => transfer.sourcePoint.runId === undefined)
            : undefined) ??
          null);
    const resultTransfer = taskResultTransfer(scope.thread.threadId, childControls, task) ?? null;
    const terminalStatus = terminalRun === undefined ? null : taskStatusForRun(terminalRun);
    const resultContextTransferId = resultTransfer?.id ?? null;
    const latestTerminalResultContextTransferId = resultTransferForRun(terminalRun)?.id ?? null;
    const executionRun =
      task.result === null
        ? (taskResultRun ?? childRun)
        : (childControls.runs.find((run) => run.id === resultTransfer?.sourcePoint.runId) ??
          childRun);
    const modelSelection = executionRun?.modelSelection ??
      childControls.thread.modelSelection ?? {
        instanceId: task.providerInstanceId,
        model: task.model,
      };
    const result = {
      taskId: task.id,
      childThreadId: task.childThreadId,
      link: formatThreadLink(
        { environmentId: scope.environmentId, threadId: task.childThreadId },
        childControls.thread.title,
      ),
      childRunId: childRun?.id ?? null,
      childNodeId: task.id,
      status,
      workState: status === "queued" && workState === "working" ? "queued" : workState,
      ...(status === "queued" && childRun?.admissionWait !== undefined
        ? { admissionWait: childRun.admissionWait }
        : {}),
      hasPendingChildRuns: hasPendingChildRuns(childControls, childRun),
      providerInstanceId: modelSelection.instanceId,
      model: modelSelection.model,
      executedModel: runExecutedModel(childControls, executionRun),
      options: modelSelection.options ?? [],
      summary: derivedResult,
      resultContextTransferId,
      latestTerminalRunId: terminalRun?.id ?? null,
      latestTerminalStatus:
        terminalStatus !== null && isTerminalTaskStatus(terminalStatus) ? terminalStatus : null,
      latestTerminalSummary: latestTerminalSummary === derivedResult ? null : latestTerminalSummary,
      latestTerminalResultContextTransferId:
        latestTerminalResultContextTransferId === resultContextTransferId
          ? null
          : latestTerminalResultContextTransferId,
      hasPendingQuestion:
        !isTerminalTaskStatus(status) &&
        childControls.runtimeRequests.some(
          (request) =>
            request.kind === "user_input" &&
            request.status === "pending" &&
            request.responseCapability.type === "live",
        ),
      pendingApproval:
        isTerminalTaskStatus(status) || task.completionDelivery?.state === "disposed"
          ? null
          : pendingTaskApproval(childControls, task.id, childRun),
      waitTimedOut,
    } satisfies OrchestratorMcpDelegateTaskResult;
    const response: OrchestratorMcpDelegateTaskResult =
      endsTaskWait(result) || task.completionDelivery?.state === "disposed"
        ? result
        : { ...result, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT };
    if (
      acknowledgeTerminal &&
      isTerminalTaskStatus(status) &&
      task.completionDelivery?.state !== "acknowledged" &&
      task.completionDelivery?.state !== "disposed"
    ) {
      const parentProjection = yield* loadCallerRecords(scope.thread.threadId, ["runs"]);
      const observingRun = ThreadManagementService.latestActiveRun({
        runs: parentProjection.runs.filter(
          (run) => run.providerInstanceId === scope.thread.providerInstanceId,
        ),
      });
      const acknowledgementRequestKey = yield* requestKey(undefined);
      yield* threadManagement
        .dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: stableCommandId({
            scope,
            requestKey: acknowledgementRequestKey,
            operation: acknowledgementOperation,
          }),
          parentThreadId: scope.thread.threadId,
          taskId,
          observedByRunId: observingRun?.id ?? null,
        })
        .pipe(
          Effect.mapError((error) =>
            failure(
              "orchestration_error",
              `Unable to acknowledge delegated task ${taskId}: ${errorMessage(error)}`,
            ),
          ),
        );
    }
    if (resultRunIds.length > 0) observe?.("taskResultLookup", resultRecords.turnItems);
    return response;
  });

  /**
   * Blocks for `mode=wait`. A wait that ends without a terminal result, including an
   * interrupted tools/call, upgrades the wake so a later result still reaches the parent.
   */
  const awaitTask = Effect.fn("OrchestratorMcpService.awaitTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    wakePolicyRequestKey: string,
    requestedTimeoutMs: number | undefined,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = (effect) =>
      effect,
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    const timeoutMs = Math.min(
      MAX_WAIT_TIMEOUT_MS,
      Math.max(1, requestedTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
    );
    const upgradeWake = threadManagement
      .dispatch({
        type: "delegated_task.wake-policy",
        commandId: stableCommandId({
          scope,
          requestKey: wakePolicyRequestKey,
          operation: "delegate-task-wake-policy",
        }),
        parentThreadId: scope.thread.threadId,
        taskId,
        completionWake: "always",
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("orchestrator-mcp.delegate-task.wake-policy-failed", {
            taskId,
            outcome:
              error._tag === "OrchestratorCommandPreviouslyRejectedError"
                ? "previously_rejected"
                : "dispatch_failed",
            error,
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestrator-mcp.delegate-task.wake-policy-failed", {
            taskId,
            outcome: "defect",
            cause,
          }),
        ),
      );
    const delivered = (waited: Option.Option<OrchestratorMcpDelegateTaskResult>) =>
      Option.isSome(waited) && isTerminalTaskStatus(waited.value.status);
    // The finalizer runs uninterruptibly, and only the wait and the fallback read are
    // restored, so a cancel just before or after the wait still upgrades without the read
    // acknowledging a result the caller never receives.
    const waited = yield* restore(waitForTask(scope, taskId, timeoutMs)).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && delivered(exit.value) ? Effect.void : upgradeWake,
      ),
    );
    if (Option.isSome(waited) && delivered(waited)) return waited.value;
    return yield* restore(readTask(scope, taskId, Option.isNone(waited), true));
  });

  /**
   * A task that runs in a linked environment, answered from its row here:
   * the follower records its result once its thread there ends.
   */
  const readRemoteTask = Effect.fn("OrchestratorMcpService.readRemoteTask")(function* (
    scope: McpThreadInvocationScope,
    task: OrchestrationV2Subagent,
    waitTimedOut: boolean,
    acknowledgeTerminal: boolean,
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    const status: OrchestratorMcpDelegateTaskResult["status"] =
      task.result === null
        ? (yield* remoteDelegation.runStatus(scope, task)) === "starting"
          ? "starting"
          : "running"
        : task.status === "completed" ||
            task.status === "failed" ||
            task.status === "cancelled" ||
            task.status === "interrupted"
          ? task.status
          : "completed";
    const terminal = isTerminalTaskStatus(status);
    if (
      acknowledgeTerminal &&
      terminal &&
      task.completionDelivery?.state !== "acknowledged" &&
      task.completionDelivery?.state !== "disposed"
    ) {
      const parentProjection = yield* loadCallerRecords(scope.thread.threadId, ["runs"]);
      const observingRun = ThreadManagementService.latestActiveRun({
        runs: parentProjection.runs.filter(
          (run) => run.providerInstanceId === scope.thread.providerInstanceId,
        ),
      });
      yield* threadManagement
        .dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: stableCommandId({
            scope,
            requestKey: yield* requestKey(undefined),
            operation: "task-status-acknowledge",
          }),
          parentThreadId: scope.thread.threadId,
          taskId: task.id,
          observedByRunId: observingRun?.id ?? null,
        })
        .pipe(
          Effect.mapError((error) =>
            failure(
              "orchestration_error",
              `Unable to acknowledge delegated task ${task.id}: ${errorMessage(error)}`,
            ),
          ),
        );
    }
    return {
      taskId: task.id,
      childThreadId: null,
      ...(task.remoteChild === undefined
        ? {}
        : {
            remoteChild: task.remoteChild,
            link: formatThreadLink(task.remoteChild, task.remoteChild.title),
          }),
      childRunId: null,
      childNodeId: task.id,
      status,
      workState: terminal ? "result_available" : "working",
      hasPendingChildRuns: false,
      providerInstanceId: task.providerInstanceId,
      model: task.model,
      executedModel: task.executedModel ?? null,
      options: task.modelSelection?.options ?? [],
      summary: task.result,
      resultContextTransferId: null,
      latestTerminalRunId: null,
      latestTerminalStatus: terminal
        ? (status as OrchestratorMcpDelegateTaskResult["latestTerminalStatus"])
        : null,
      latestTerminalSummary: null,
      latestTerminalResultContextTransferId: null,
      // Its questions and approvals are answered in the environment it runs in.
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut,
    } satisfies OrchestratorMcpDelegateTaskResult;
  });

  const waitForTask = Effect.fn("OrchestratorMcpService.waitForTask")(
    function* (scope: McpThreadInvocationScope, taskId: NodeId, _timeoutMs: number) {
      const streamError = (error: unknown) =>
        failure(
          "orchestration_error",
          `Unable to watch delegated task ${taskId}: ${errorMessage(error)}`,
        );
      // One global cursor before both reads captures later events from either thread.
      const afterSequence = yield* threadManagement
        .getThreadEventSequence(scope.thread.threadId)
        .pipe(Effect.mapError(streamError));
      const initial = yield* readTask(scope, taskId, false, true);
      if (endsTaskWait(initial)) {
        return Option.some(initial);
      }
      // One stream per event type, so transcript events never fill a buffer.
      // A remote task has no child here; its completion lands on the parent.
      const childThreadId = initial.childThreadId;
      const wakeEvents =
        childThreadId === null
          ? TASK_WAKE_EVENTS.filter(({ thread }) => thread === "parent")
          : TASK_WAKE_EVENTS;
      return yield* Stream.mergeAll(
        wakeEvents.map(({ thread, eventType }) =>
          threadManagement
            .streamStoredEventsFrom({
              threadId:
                thread === "parent" || childThreadId === null
                  ? scope.thread.threadId
                  : childThreadId,
              afterSequence,
              eventType,
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  thread === "child" ||
                  event.type !== "subagent.updated" ||
                  event.payload.id === taskId,
              ),
            ),
        ),
        { concurrency: "unbounded" },
      ).pipe(
        Stream.mapError(streamError),
        Stream.mapEffect(() => readTask(scope, taskId, false, true)),
        Stream.filter(endsTaskWait),
        Stream.runHead,
      );
    },
    (effect, scope, _taskId, timeoutMs) =>
      effect.pipe(
        Effect.timeoutOption(Duration.millis(timeoutMs)),
        Effect.map(Option.flatten),
        freeingSlot(scope.thread.threadId),
      ),
  );

  const refExists = (cwd: string, revision: string) =>
    gitDriver.resolveCommit({ cwd, revision }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  const resolveScheduledTaskBaseRef = Effect.fn(
    "OrchestratorMcpService.resolveScheduledTaskBaseRef",
  )(function* (cwd: string) {
    const remoteName = yield* gitDriver
      .resolvePrimaryRemoteName(cwd)
      .pipe(Effect.orElseSucceed(() => null));
    const conventional = ["main", "master"];
    if (remoteName !== null) {
      const remoteDefault = yield* gitDriver
        .resolveDefaultBranchName(cwd, remoteName)
        .pipe(Effect.orElseSucceed(() => null));
      // Fetch does not update a recorded HEAD, so it can outlive the branch it names.
      for (const branch of remoteDefault === null
        ? conventional
        : [remoteDefault, ...conventional]) {
        // Launch resolves a bare name through a local branch's upstream, or else assumes `origin`.
        if (yield* refExists(cwd, `refs/remotes/${remoteName}/${branch}`)) {
          return `${remoteName}/${branch}`;
        }
      }
    }
    // Local-only repositories, or a remote with neither a usable HEAD nor a conventional branch.
    for (const branch of conventional) {
      if (yield* refExists(cwd, `refs/heads/${branch}`)) return branch;
    }
    return "main";
  });

  const scheduledTaskWorkspaceStrategy = Effect.fn(
    "OrchestratorMcpService.scheduledTaskWorkspaceStrategy",
  )(function* (boundToThread: boolean, projectId: ProjectId) {
    if (boundToThread) return { type: "root" as const };
    const { workspaceRoot } = yield* requireProject(projectId);
    return {
      type: "worktree" as const,
      baseRef: yield* resolveScheduledTaskBaseRef(workspaceRoot),
      startFromOrigin: true,
    };
  });

  const scheduledTaskRunModes = Effect.fn("OrchestratorMcpService.scheduledTaskRunModes")(
    function* (task: ScheduledTask) {
      const modes = [{ runtimeMode: task.runtimeMode, interactionMode: task.interactionMode }];
      if (task.threadId === null) return modes;
      const bound = yield* threadManagement
        .getThreadShell(task.threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      return bound === null || bound.deletedAt !== null ? modes : [...modes, bound];
    },
  );

  const withinLimits = (
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
    modes: { readonly runtimeMode: RuntimeMode; readonly interactionMode: ProviderInteractionMode },
  ) =>
    runtimeModeRank(modes.runtimeMode) <= runtimeModeRank(limits.runtimeMode) &&
    interactionModeRank(modes.interactionMode) <= interactionModeRank(limits.interactionMode);

  /**
   * Creation returns a webhook URL only to callers allowed to start its runs: never a read-only
   * client, and a thread caller only with a live turn at modes covering every mode the task runs at.
   */
  const summarizeScheduledTask = Effect.fn("OrchestratorMcpService.summarizeScheduledTask")(
    function* (
      scope: McpInvocationScope,
      caller: {
        readonly parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined;
        readonly limits: {
          readonly runtimeMode: RuntimeMode;
          readonly interactionMode: ProviderInteractionMode;
        };
      },
      task: ScheduledTask,
    ) {
      const live =
        caller.parent === undefined
          ? scope.client?.access !== "read-only"
          : Exit.isSuccess(yield* Effect.exit(assertLiveCaller(scope, caller.parent)));
      const modes = yield* scheduledTaskRunModes(task).pipe(Effect.option);
      return scheduledTaskSummary(
        task,
        live &&
          Option.isSome(modes) &&
          modes.value.every((mode) => withinLimits(caller.limits, mode)),
      );
    },
  );

  const requireScheduledTaskWithinLimits = Effect.fn(
    "OrchestratorMcpService.requireScheduledTaskWithinLimits",
  )(function* (
    task: ScheduledTask,
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
  ) {
    for (const modes of yield* scheduledTaskRunModes(task)) {
      yield* resolveRuntimeMode(limits.runtimeMode, modes.runtimeMode);
      yield* resolveInteractionMode(limits.interactionMode, modes.interactionMode);
    }
  });

  /**
   * A scheduled task the caller may change: one whose runs execute at modes no
   * broader than the caller's own, so editing its prompt cannot run work above
   * the caller's limits.
   */
  const loadScheduledTask = Effect.fn("OrchestratorMcpService.loadScheduledTask")(function* (
    scheduledTaskId: ScheduledTask["id"],
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
  ): Effect.fn.Return<ScheduledTask, OrchestratorMcpFailure> {
    const { tasks } = yield* scheduledTasks
      .list()
      .pipe(
        Effect.mapError((error) =>
          failure("orchestration_error", `Could not load scheduled task: ${error.message}`),
        ),
      );
    const task = tasks.find((candidate) => candidate.id === scheduledTaskId);
    if (task === undefined) {
      return yield* failure("task_not_found", `Scheduled task ${scheduledTaskId} was not found.`);
    }
    yield* requireScheduledTaskWithinLimits(task, limits);
    return task;
  });

  /** Whether the caller is one of the run's step threads, or a thread a step launched. */
  const isWithinRunStep = Effect.fn("OrchestratorMcpService.isWithinRunStep")(function* (
    parent: Pick<OrchestrationV2ThreadProjection, "thread">,
    runId: PipelineRun["id"],
  ): Effect.fn.Return<boolean, OrchestratorMcpFailure> {
    let thread: Pick<OrchestrationV2ThreadShell, "pipeline" | "lineage"> | null = parent.thread;
    for (let hop = 0; thread !== null && hop <= PIPELINE_LINEAGE_MAX_HOPS; hop += 1) {
      if (thread.pipeline?.runId === runId && thread.pipeline.stepId !== null) return true;
      const parentThreadId: ThreadId | null = thread.lineage.parentThreadId;
      if (parentThreadId === null) return false;
      thread = yield* threadManagement
        .getThreadShell(parentThreadId)
        .pipe(Effect.mapError(threadManagementFailure));
    }
    return false;
  });

  /** Pipelines have no plan mode, and a step never runs broader than the caller's runtime mode. */
  const assertPipelineWithinLimits = Effect.fn("OrchestratorMcpService.assertPipelineWithinLimits")(
    function* (
      limits: {
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
      },
      steps: ReadonlyArray<Pick<PipelineRun["definition"]["steps"][number], "runtimeMode">>,
      planModeRefusal = "Pipelines cannot run in plan mode, and this thread is in plan mode. Leave plan mode first, or ask the user to run the pipeline.",
    ) {
      if (limits.interactionMode === "plan") {
        return yield* failure("interaction_mode_escalation_denied", planModeRefusal);
      }
      for (const step of steps) yield* resolveRuntimeMode(limits.runtimeMode, step.runtimeMode);
    },
  );

  /** A worktree strategy based on a checkout's current commit, which the project root must also contain. */
  const worktreeStrategyFromCheckout = Effect.fn(
    "OrchestratorMcpService.worktreeStrategyFromCheckout",
  )(function* (input: {
    readonly project: { readonly title: string; readonly workspaceRoot: string };
    readonly checkoutPath: string | null;
    readonly branch: string | null;
    readonly unresolvedMessage: string;
    readonly outsideProjectMessage: (where: string) => string;
  }) {
    const { project, checkoutPath } = input;
    const base = yield* gitDriver
      .resolveCommit({ cwd: checkoutPath ?? project.workspaceRoot, revision: "HEAD" })
      .pipe(Effect.mapError(() => failure("invalid_request", input.unresolvedMessage)));
    // Launch preparation creates the worktree from the project root, so a
    // checkout in another repository (such as a Git folder inside Scratch)
    // would hand it a commit it cannot find.
    if (checkoutPath !== null) {
      yield* gitDriver
        .resolveCommit({ cwd: project.workspaceRoot, revision: base.commitSha })
        .pipe(
          Effect.mapError(() =>
            failure(
              "invalid_request",
              input.outsideProjectMessage(`project "${project.title}" (${project.workspaceRoot})`),
            ),
          ),
        );
    }
    // Other repositories in the project can only match a branch name, so name the
    // checkout's branch when it still points at the checkout's commit.
    const branch = input.branch;
    const branchAtBase =
      branch !== null &&
      (yield* gitDriver
        .resolveCommit({ cwd: project.workspaceRoot, revision: `refs/heads/${branch}` })
        .pipe(
          Effect.map((resolved) => resolved.commitSha === base.commitSha),
          Effect.orElseSucceed(() => false),
        ));
    return {
      type: "worktree",
      baseRef: branchAtBase ? branch : base.commitSha,
      startFromOrigin: false,
    } satisfies OrchestrationV2ThreadLaunchWorkspaceStrategy;
  });

  /** The id when it matches, else the one pipeline with this name, ignoring case. */
  const runAttention = Effect.fn("OrchestratorMcpService.runAttention")(function* (
    run: PipelineRun,
  ) {
    const pauseReason = run.status === "paused" ? (run.pauseReason ?? "awaiting_continue") : null;
    if (run.status !== "running" && run.status !== "paused") return null;
    if (pauseReason !== null && pauseReason !== "awaiting_handoff") return pauseReason;
    const threadId = run.steps[run.currentStepIndex]?.childThreadId ?? null;
    if (threadId === null) return pauseReason;
    const shell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.mapError(threadManagementFailure));
    // A turn running again (a wake turn or the user's reply) is busy, as clients show it.
    if (pauseReason === null || shell?.activeRunId != null) {
      return shell?.pendingRuntimeRequest == null ? null : ("pending_request" as const);
    }
    if (shell === null) return pauseReason;
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
    );
    const nowMs = yield* Clock.currentTimeMillis;
    // A step waiting on its own background work is not waiting on the user, until it looks stuck.
    const wait = classifyBackgroundWait(
      {
        activeRunId: shell.activeRunId,
        archived: shell.archivedAt !== null,
        pendingBackgroundTasks: shell.pendingBackgroundTasks,
        lastRunEndedAtMs:
          shell.latestRunCompletedAt == null
            ? null
            : DateTime.toEpochMillis(shell.latestRunCompletedAt),
      },
      { nowMs, afterHours: settings.possiblyStuckAfterHours },
    );
    return wait === null ? pauseReason : wait === "possibly_stuck" ? wait : null;
  });

  const resolvePipeline = Effect.fn("OrchestratorMcpService.resolvePipeline")(function* (
    key: string,
  ) {
    const { pipelines: all } = yield* pipelines.list().pipe(Effect.mapError(pipelineFailure));
    const byId = all.find((pipeline) => pipeline.id === key);
    if (byId !== undefined) return byId;
    const wanted = key.trim().toLowerCase();
    const byName = all.filter((pipeline) => pipeline.name.trim().toLowerCase() === wanted);
    if (byName.length === 1 && byName[0] !== undefined) return byName[0];
    if (byName.length > 1) {
      return yield* failure(
        "invalid_request",
        `More than one pipeline is named "${key}". Pass one of these ids: ${byName.map((pipeline) => pipeline.id).join(", ")}.`,
      );
    }
    return yield* failure(
      "invalid_request",
      `Pipeline "${key}" was not found. Call list_pipelines for the available ids and names.`,
    );
  });

  return OrchestratorMcpService.of({
    scheduleTask: Effect.fn("OrchestratorMcpService.scheduleTask")(function* (scope, input) {
      const { parent, limits } = yield* loadCaller(scope, ["runs"]);
      const projectId = yield* resolveProjectTarget(parent, input.projectId);
      yield* assertLiveCallerForOtherProject(scope, parent, projectId);
      const project = yield* requireProject(projectId);
      const bindToCurrentThread =
        input.bindToCurrentThread ??
        (parent !== undefined && parent.thread.projectId === projectId);
      if (bindToCurrentThread && (parent === undefined || parent.thread.projectId !== projectId)) {
        return yield* failure(
          "invalid_request",
          parent === undefined
            ? "bindToCurrentThread needs an agent running inside a T3 thread."
            : "bindToCurrentThread binds to this thread, which belongs to a different project.",
        );
      }
      const modelSelection =
        parent?.thread.modelSelection ?? (yield* projectDefaultModelSelection(project));
      const derivedTitle = promptTitle(input.prompt);
      const title =
        firstLineTitle(input.title) ?? (derivedTitle.length > 0 ? derivedTitle : "Scheduled task");
      // Scope the idempotency key by provider session so two callers
      // reusing the same clientRequestId cannot collide on one task row.
      const commandId =
        input.clientRequestId === undefined
          ? undefined
          : stableCommandId({
              scope,
              requestKey: input.clientRequestId,
              operation: "schedule-task",
            });
      const upsertInput: ScheduledTaskUpsertInput = {
        title,
        prompt: input.prompt,
        enabled: input.enabled ?? true,
        schedule: input.schedule,
        projectId,
        threadId: bindToCurrentThread && parent !== undefined ? parent.thread.id : null,
        threadMode: input.freshSession
          ? "fresh_session"
          : bindToCurrentThread
            ? "continue"
            : "new_thread",
        workspaceStrategy: yield* scheduledTaskWorkspaceStrategy(bindToCurrentThread, projectId),
        modelSelection,
        runtimeMode: limits.runtimeMode,
        interactionMode: limits.interactionMode,
        ...(input.sendMode === undefined ? {} : { sendMode: input.sendMode }),
        createdBy: "agent",
        creationSource: "mcp",
        ...(commandId === undefined ? {} : { commandId }),
      };
      // A replayed key rewrites the task it created, which its user may since have raised or
      // rebound: that is an edit of the task as it now stands.
      if (commandId !== undefined) {
        const replayedId = ScheduledTaskService.scheduledTaskIdForCommand(commandId);
        const { tasks } = yield* scheduledTasks
          .list()
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not load scheduled task: ${error.message}`),
            ),
          );
        const replayed = tasks.find((candidate) => candidate.id === replayedId);
        if (replayed !== undefined) yield* requireScheduledTaskWithinLimits(replayed, limits);
      }
      const { task } = yield* scheduledTasks
        .upsert(upsertInput)
        .pipe(
          Effect.mapError((error) =>
            failure("orchestration_error", `Could not schedule task: ${error.message}`),
          ),
        );
      return yield* summarizeScheduledTask(scope, { parent, limits }, task);
    }),
    listScheduledTasks: Effect.fn("OrchestratorMcpService.listScheduledTasks")(
      function* (scope, input) {
        const { parent } = yield* loadCaller(scope, []);
        const projectId = input.projectId ?? parent?.thread.projectId;
        const { tasks } = yield* scheduledTasks
          .list()
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not list scheduled tasks: ${error.message}`),
            ),
          );
        return {
          tasks: tasks
            .filter(
              (task) =>
                (projectId === undefined || task.projectId === projectId) &&
                (input.scheduledTaskId === undefined || task.id === input.scheduledTaskId),
            )
            .map((task) => {
              const summary = scheduledTaskSummary(task, false);
              if (input.scheduledTaskId !== undefined) return summary;
              const { prompt: _prompt, ...row } = summary;
              return row;
            }),
        };
      },
    ),
    updateScheduledTask: Effect.fn("OrchestratorMcpService.updateScheduledTask")(
      function* (scope, input) {
        const { parent, limits } = yield* loadCaller(scope, ["runs"]);
        const existing = yield* loadScheduledTask(input.scheduledTaskId, limits);
        yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
        if (
          input.bindToCurrentThread === true &&
          (parent === undefined || parent.thread.projectId !== existing.projectId)
        ) {
          return yield* failure(
            "invalid_request",
            parent === undefined
              ? "bindToCurrentThread needs an agent running inside a T3 thread."
              : "bindToCurrentThread binds to this thread, which belongs to a different project.",
          );
        }
        // A save keeps a bound thread unless the task goes back to new threads, so this pair
        // would leave runs in the old thread.
        if (
          input.bindToCurrentThread === false &&
          input.freshSession === true &&
          existing.threadId !== null
        ) {
          return yield* failure(
            "invalid_request",
            "To move this task to a new thread with fresh sessions, first unbind it with bindToCurrentThread: false, then set freshSession: true in a second call.",
          );
        }
        const threadId =
          input.bindToCurrentThread === undefined
            ? existing.threadId
            : input.bindToCurrentThread && parent !== undefined
              ? parent.thread.id
              : null;
        // Reset the workspace only when the binding flips, so unbinding cannot leave runs in the shared checkout.
        const workspaceStrategy =
          (threadId === null) === (existing.threadId === null)
            ? existing.workspaceStrategy
            : yield* scheduledTaskWorkspaceStrategy(threadId !== null, existing.projectId);
        const upsertInput: ScheduledTaskUpsertInput = {
          id: existing.id,
          requireExisting: true,
          title: firstLineTitle(input.title) ?? existing.title,
          prompt: input.prompt ?? existing.prompt,
          enabled: input.enabled ?? existing.enabled,
          schedule: input.schedule ?? existing.schedule,
          projectId: existing.projectId,
          threadId,
          threadMode:
            input.freshSession === undefined && input.bindToCurrentThread === undefined
              ? scheduledTaskThreadMode(existing)
              : (input.freshSession ??
                  (input.bindToCurrentThread !== false &&
                    scheduledTaskThreadMode(existing) === "fresh_session"))
                ? "fresh_session"
                : threadId === null &&
                    (input.bindToCurrentThread === false ||
                      scheduledTaskThreadMode(existing) === "new_thread")
                  ? "new_thread"
                  : "continue",
          workspaceStrategy,
          // Omitted keeps the stored mode, which may be one only Settings offers.
          ...(input.sendMode === undefined ? {} : { sendMode: input.sendMode }),
          modelSelection: existing.modelSelection,
          runtimeMode: existing.runtimeMode,
          interactionMode: existing.interactionMode,
          createdBy: existing.createdBy,
          creationSource: existing.creationSource,
        };
        const { task } = yield* scheduledTasks
          .upsert(upsertInput)
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not update scheduled task: ${error.message}`),
            ),
          );
        return scheduledTaskSummary(task, false);
      },
    ),
    deleteScheduledTask: Effect.fn("OrchestratorMcpService.deleteScheduledTask")(
      function* (scope, input) {
        const { parent, limits } = yield* loadCaller(scope, ["runs"]);
        const existing = yield* loadScheduledTask(input.scheduledTaskId, limits);
        yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
        yield* scheduledTasks
          .delete({ id: existing.id })
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not delete scheduled task: ${error.message}`),
            ),
          );
        return { scheduledTaskId: existing.id, deleted: true };
      },
    ),
    listPipelines: Effect.fn("OrchestratorMcpService.listPipelines")(function* (scope) {
      yield* loadCaller(scope, []);
      const { pipelines: all } = yield* pipelines.list().pipe(Effect.mapError(pipelineFailure));
      return {
        pipelines: all.map((pipeline) => ({
          pipelineId: pipeline.id,
          name: pipeline.name,
          promptOptional: pipeline.promptOptional,
          steps: pipeline.steps.map((step, index) => ({
            stepId: step.id,
            name: step.name,
            providerInstanceId: step.modelSelection.instanceId,
            model: step.modelSelection.model,
            runtimeMode: step.runtimeMode,
            pauseBefore: step.pauseBefore,
            compactAfterHandoff: resolvePipelineStepCompaction(pipeline.steps, index),
          })),
        })),
      };
    }),
    getPipeline: Effect.fn("OrchestratorMcpService.getPipeline")(function* (scope, input) {
      yield* loadCaller(scope, []);
      return pipelineView(yield* resolvePipeline(input.pipeline));
    }),
    savePipeline: Effect.fn("OrchestratorMcpService.savePipeline")(function* (scope, input) {
      const { parent, limits } = yield* loadCaller(scope, []);
      yield* assertPipelineWithinLimits(
        limits,
        [],
        "Pipelines cannot be changed in plan mode, and this thread is in plan mode. Leave plan mode first, or ask the user to change the pipeline in Settings.",
      );
      if (input.steps !== undefined && input.stepEdits !== undefined) {
        return yield* failure("invalid_request", "Pass `steps` or `stepEdits`, not both.");
      }
      const existing =
        input.pipeline === undefined ? undefined : yield* resolvePipeline(input.pipeline);
      if (existing === undefined) {
        if (input.stepEdits !== undefined) {
          return yield* failure(
            "invalid_request",
            "`stepEdits` changes an existing pipeline. Pass `pipeline`, or give the full `steps` to create one.",
          );
        }
        if (input.name === undefined || input.steps === undefined) {
          return yield* failure("invalid_request", "A new pipeline needs a `name` and `steps`.");
        }
      } else if (
        input.name === undefined &&
        input.steps === undefined &&
        input.stepEdits === undefined &&
        input.promptOptional === undefined &&
        input.defaultPrompt === undefined
      ) {
        return yield* failure(
          "invalid_request",
          "Pass `name`, `steps`, `stepEdits`, `promptOptional` or `defaultPrompt` to change.",
        );
      }
      const commandId =
        existing === undefined && input.clientRequestId !== undefined
          ? stableCommandId({
              scope,
              requestKey: input.clientRequestId,
              operation: "save-pipeline",
            })
          : undefined;
      if (commandId !== undefined) {
        // PipelineService applies a replayed create as an edit; an agent's reused key must not.
        const { pipelines: all } = yield* pipelines.list().pipe(Effect.mapError(pipelineFailure));
        const replayed = all.find(
          (pipeline) => pipeline.id === PipelineService.pipelineIdForCommand(commandId),
        );
        if (replayed !== undefined) return pipelineView(replayed);
      }

      const problems: string[] = [];
      const problem = (message: string) => void problems.push(message);
      const callerSelection = parent?.thread.modelSelection;
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
      );
      const defaultRuntimeMode =
        runtimeModeRank(settings.defaultRuntimeMode) <= runtimeModeRank(limits.runtimeMode)
          ? settings.defaultRuntimeMode
          : limits.runtimeMode;
      const providers = yield* loadProviders;
      const capableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
      const descriptorsOf = (instanceId: string, model: string) =>
        providers
          .find((provider) => provider.instanceId === instanceId)
          ?.models.find((candidate) => candidate.slug === model)?.capabilities?.optionDescriptors;
      const stepList = (existing?.steps ?? [])
        .map((step) => `${step.id} (${step.name})`)
        .join(", ");

      const withFields = (base: PipelineStep, fields: PipelineStepFields): PipelineStep => {
        const instanceId = fields.providerInstanceId ?? base.modelSelection.instanceId;
        const model = fields.model ?? base.modelSelection.model;
        if (instanceId !== base.modelSelection.instanceId && fields.model === undefined) {
          problem(`Step "${base.name}": a new providerInstanceId needs a model.`);
        }
        // Options belong to a model; a different model starts without the old one's.
        const sameModel =
          instanceId === base.modelSelection.instanceId && model === base.modelSelection.model;
        const options = fields.options ?? (sameModel ? base.modelSelection.options : undefined);
        return {
          ...base,
          name: fields.name ?? base.name,
          promptTemplate: fields.promptTemplate ?? base.promptTemplate,
          modelSelection: {
            instanceId,
            model,
            ...(options === undefined || options.length === 0 ? {} : { options }),
          },
          runtimeMode: fields.runtimeMode ?? base.runtimeMode,
          skills: fields.skills ?? base.skills,
          pauseBefore: fields.pauseBefore ?? base.pauseBefore,
          ...((fields.compactAfterHandoff ?? base.compactAfterHandoff) === undefined
            ? {}
            : { compactAfterHandoff: fields.compactAfterHandoff ?? base.compactAfterHandoff }),
        };
      };

      type Draft = {
        readonly lockedId: string | null;
        readonly position: number;
        readonly step: Omit<PipelineStep, "id">;
      };
      const newStep = (fields: PipelineStepFields, label: string): Draft["step"] | undefined => {
        if (fields.name === undefined || fields.promptTemplate === undefined) {
          problem(`${label}: a new step needs a name and a promptTemplate.`);
          return undefined;
        }
        const sameAsCaller =
          callerSelection !== undefined &&
          (fields.providerInstanceId ?? callerSelection.instanceId) === callerSelection.instanceId;
        const instanceId = fields.providerInstanceId ?? callerSelection?.instanceId;
        const model = fields.model ?? (sameAsCaller ? callerSelection?.model : undefined);
        if (instanceId === undefined) {
          problem(
            `${label}: pass providerInstanceId and model; this caller has no thread to inherit them from. See orchestrator_capabilities.`,
          );
          return undefined;
        }
        if (model === undefined) {
          problem(`${label}: pass a model with providerInstanceId. See orchestrator_capabilities.`);
          return undefined;
        }
        // Inherited options are cleaned the way delegate_task cleans them.
        const descriptors = descriptorsOf(instanceId, model);
        const options =
          fields.options ??
          (sameAsCaller && model === callerSelection?.model
            ? knownOptions(
                withLegacyUltracodeEffort(descriptors, callerSelection.options),
                descriptors,
              )
            : undefined);
        return {
          name: fields.name,
          promptTemplate: fields.promptTemplate,
          modelSelection: {
            instanceId,
            model,
            ...(options === undefined || options.length === 0 ? {} : { options }),
          },
          runtimeMode: fields.runtimeMode ?? defaultRuntimeMode,
          skills: fields.skills ?? [],
          pauseBefore: fields.pauseBefore ?? false,
          ...(fields.compactAfterHandoff === undefined
            ? {}
            : { compactAfterHandoff: fields.compactAfterHandoff }),
        };
      };

      const drafts: Draft[] = [];
      if (input.steps !== undefined) {
        input.steps.forEach((entry, position) => {
          const label = `Step ${position + 1}`;
          const kept = existing?.steps.find((step) => step.id === entry.stepId);
          if (kept !== undefined) {
            const { id, ...step } = withFields(kept, entry);
            drafts.push({ lockedId: id, position, step });
            return;
          }
          if (entry.stepId !== undefined && !isPipelineStepId(entry.stepId)) {
            problem(
              `${label}: a stepId has at most ${PIPELINE_STEP_ID_MAX_LENGTH} lowercase letters, digits, - or _.`,
            );
            return;
          }
          if (
            entry.stepId !== undefined &&
            existing !== undefined &&
            (entry.name === undefined || entry.promptTemplate === undefined)
          ) {
            problem(
              `${label}: no step has id "${entry.stepId}". Its steps: ${stepList}. A new step needs a name and a promptTemplate.`,
            );
            return;
          }
          // A new step keeps a stepId it was given, so templates copied with their ids still resolve.
          const step = newStep(entry, label);
          if (step !== undefined) drafts.push({ lockedId: entry.stepId ?? null, position, step });
        });
      } else if (existing !== undefined) {
        const edits = new Map<number, PipelineStepFields[]>();
        for (const { step: key, ...fields } of input.stepEdits ?? []) {
          const at = resolvePipelineStepKey(existing.steps, key);
          if (at === -1) {
            return yield* failure(
              "invalid_request",
              `Step "${key}" is not in pipeline "${existing.name}". Its steps: ${stepList}.`,
            );
          }
          edits.set(at, [...(edits.get(at) ?? []), fields]);
        }
        existing.steps.forEach((current, position) => {
          const { id, ...step } = (edits.get(position) ?? []).reduce(withFields, current);
          drafts.push({ lockedId: id, position, step });
        });
      }

      const name = (input.name ?? existing?.name ?? "").trim();
      if (name === "") problem("Give the pipeline a name.");
      else if (name.length > PIPELINE_NAME_MAX_LENGTH) {
        problem(`The pipeline name has at most ${PIPELINE_NAME_MAX_LENGTH} characters.`);
      }
      if (drafts.length === 0 && problems.length === 0) problem("Add at least one step.");
      else if (drafts.length > PIPELINE_MAX_STEPS) {
        problem(`A pipeline has at most ${PIPELINE_MAX_STEPS} steps.`);
      }

      const ids = resolveStepIds(
        drafts.map(({ lockedId, step }) => ({ lockedId, name: step.name })),
      );
      const labels: string[] = [];
      const steps: PipelineStep[] = drafts.map(({ step, position }, index) => {
        const trimmedName = step.name.trim();
        const label =
          trimmedName === "" || trimmedName.length > PIPELINE_NAME_MAX_LENGTH
            ? `Step ${position + 1}`
            : `Step "${trimmedName}"`;
        labels.push(label);
        if (trimmedName === "") problem(`${label}: give the step a name.`);
        else if (trimmedName.length > PIPELINE_NAME_MAX_LENGTH) {
          problem(`${label}: the name has at most ${PIPELINE_NAME_MAX_LENGTH} characters.`);
        }
        if (step.promptTemplate.trim() === "") problem(`${label}: write a prompt template.`);
        if (step.skills.length > PIPELINE_STEP_SKILLS_MAX) {
          problem(`${label}: a step has at most ${PIPELINE_STEP_SKILLS_MAX} skills.`);
        }
        const skills = step.skills.map((skill) => normalizeSkillName(skill) ?? skill);
        if (step.skills.some((skill) => normalizeSkillName(skill) === null)) {
          problem(`${label}: a skill name has an invalid character.`);
        }
        return {
          ...step,
          id: PipelineStepId.make(ids[index]!),
          // Blank names already failed above; a stand-in keeps them out of "used twice" issues.
          name: trimmedName || `Step ${position + 1}`,
          promptTemplate: step.promptTemplate.trim(),
          skills,
        };
      });
      for (const issue of pipelineDefinitionIssues(steps)) problem(issue.message);

      steps.forEach((step, index) => {
        const { instanceId, model, options = [] } = step.modelSelection;
        const before = existing?.steps.find((candidate) => candidate.id === step.id);
        const modelChanged =
          before?.modelSelection.instanceId !== instanceId || before.modelSelection.model !== model;
        const optionsChanged =
          JSON.stringify(before?.modelSelection.options ?? []) !== JSON.stringify(options);
        if (!modelChanged && !optionsChanged) return;
        const provider = providers.find((candidate) => candidate.instanceId === instanceId);
        if (
          provider === undefined ||
          providerConstraints(provider, capableInstanceIds.has(instanceId)).length > 0
        ) {
          problem(
            `${labels[index]}: provider ${instanceId} isn't available here. See orchestrator_capabilities for the provider instances.`,
          );
          return;
        }
        const callersModel =
          before === undefined &&
          instanceId === callerSelection?.instanceId &&
          model === callerSelection.model;
        if (
          modelChanged &&
          !callersModel &&
          provider.models.length > 0 &&
          !provider.models.some((candidate) => candidate.slug === model)
        ) {
          problem(
            `${labels[index]}: provider ${instanceId} has no model ${model}. See orchestrator_capabilities.`,
          );
          return;
        }
        const invalid = invalidOptionSelections(options, descriptorsOf(instanceId, model));
        if (invalid.length > 0) problem(`${labels[index]}: ${invalid.join(" ")}`);
      });
      if (problems.length > 0) return yield* failure("invalid_request", problems.join(" "));

      // Every step counts, not only changed ones: a step's prompt can steer the steps after it.
      const tooBroad = steps.flatMap((step, index) =>
        runtimeModeRank(step.runtimeMode) > runtimeModeRank(limits.runtimeMode)
          ? [`${labels[index]} (${step.runtimeMode})`]
          : [],
      );
      if (tooBroad.length > 0) {
        return yield* failure(
          "runtime_mode_escalation_denied",
          `${tooBroad.join(", ")} would run broader than your runtime mode, ${limits.runtimeMode}. Set ${tooBroad.length === 1 ? "it" : "them"} to ${limits.runtimeMode} or narrower, or ask the user to change the pipeline in Settings.`,
        );
      }
      const upsert: PipelineUpsertInput = {
        ...(existing !== undefined
          ? { id: existing.id, requireExisting: true }
          : commandId === undefined
            ? {}
            : { commandId }),
        name,
        steps,
        ...(input.promptOptional === undefined ? {} : { promptOptional: input.promptOptional }),
        ...(input.defaultPrompt === undefined ? {} : { defaultPrompt: input.defaultPrompt.trim() }),
      };
      const { pipeline } = yield* pipelines.upsert(upsert).pipe(Effect.mapError(pipelineFailure));
      return pipelineView(pipeline);
    }),
    deletePipeline: Effect.fn("OrchestratorMcpService.deletePipeline")(function* (scope, input) {
      const { limits } = yield* loadCaller(scope, []);
      yield* assertPipelineWithinLimits(
        limits,
        [],
        "Pipelines cannot be changed in plan mode, and this thread is in plan mode. Leave plan mode first, or ask the user to delete the pipeline in Settings.",
      );
      const existing = yield* resolvePipeline(input.pipeline);
      yield* pipelines.delete({ id: existing.id }).pipe(Effect.mapError(pipelineFailure));
      return { pipelineId: existing.id, deleted: true };
    }),
    startPipeline: Effect.fn("OrchestratorMcpService.startPipeline")(function* (scope, input) {
      const { parent, limits } = yield* loadCaller(scope, ["runs"]);
      yield* assertPipelineWithinLimits(limits, []);
      const projectId = yield* resolveProjectTarget(parent, input.projectId);
      yield* assertLiveCallerForOtherProject(scope, parent, projectId);
      const project = yield* requireProject(projectId);
      const pipeline = yield* resolvePipeline(input.pipeline);
      const callerWorktree =
        parent !== undefined && parent.thread.projectId === projectId
          ? parent.thread.worktreePath
          : null;
      const workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy =
        input.worktree === true
          ? yield* worktreeStrategyFromCheckout({
              project,
              checkoutPath: callerWorktree,
              branch: parent?.thread.branch ?? null,
              unresolvedMessage: "Unable to resolve the checkout commit for the worktree.",
              outsideProjectMessage: (where) =>
                `The worktree is created in ${where}, which does not contain this checkout's commit. Omit worktree to run in this checkout.`,
            })
          : callerWorktree === null
            ? { type: "root" }
            : {
                type: "existing_worktree",
                worktreePath: callerWorktree,
                ...(parent?.thread.branch ? { branch: parent.thread.branch } : {}),
              };
      const { issueLaunch } = input;
      const { run } = yield* pipelines
        .start(
          {
            ...(input.clientRequestId === undefined
              ? {}
              : {
                  commandId: stableCommandId({
                    scope,
                    requestKey: input.clientRequestId,
                    operation: "start-pipeline",
                  }),
                }),
            pipelineId: pipeline.id,
            projectId,
            input: input.prompt,
            workspaceStrategy: withIssueBranch(workspaceStrategy, issueLaunch?.branchName),
            creationSource: "mcp",
            ...(issueLaunch === undefined
              ? {}
              : {
                  context: { version: 1, records: [issueLaunch.record] },
                  issue: { ...issueLaunch.link, projectId },
                }),
          },
          { createdBy: "agent", modeLimit: limits },
        )
        .pipe(Effect.mapError(pipelineFailure));
      return pipelineRunSummary(scope.environmentId, run);
    }),
    pipelineStatus: Effect.fn("OrchestratorMcpService.pipelineStatus")(function* (scope, input) {
      yield* loadCaller(scope, []);
      const run = yield* pipelines.getRun(input.runId).pipe(Effect.mapError(pipelineFailure));
      return pipelineRunSummary(scope.environmentId, run);
    }),
    listPipelineRuns: Effect.fn("OrchestratorMcpService.listPipelineRuns")(
      function* (scope, input) {
        yield* loadCaller(scope, []);
        const pipelineId =
          input.pipeline === undefined ? undefined : (yield* resolvePipeline(input.pipeline)).id;
        // An empty list is no filter: clients that fill every optional field send `[]`.
        const requested =
          input.statuses === undefined || input.statuses.length === 0 ? undefined : input.statuses;
        // Only a live run can wait for the user.
        const statuses = input.needsAttention
          ? (requested ?? LIVE_PIPELINE_RUN_STATUSES).filter((status) =>
              LIVE_PIPELINE_RUN_STATUSES.includes(status),
            )
          : requested;
        const runIds = yield* pipelines
          .listRunIds({ statuses, pipelineId, projectId: input.projectId })
          .pipe(Effect.mapError(pipelineFailure));
        const loadListItem = Effect.fn("OrchestratorMcpService.loadPipelineRunListItem")(function* (
          runId: PipelineRunId,
        ) {
          const run = yield* pipelines.getRun(runId).pipe(Effect.mapError(pipelineFailure));
          return pipelineRunListItem(scope.environmentId, run, yield* runAttention(run));
        });
        const cursor = input.cursor ?? 0;
        const limit = input.limit ?? DEFAULT_PIPELINE_RUN_LIST_LIMIT;
        // Attention needs each live run read before paging; live runs are few.
        const waiting = input.needsAttention
          ? (yield* Effect.forEach(runIds, loadListItem)).filter((run) => run.attention !== null)
          : undefined;
        const total = waiting?.length ?? runIds.length;
        const runs =
          waiting?.slice(cursor, cursor + limit) ??
          (yield* Effect.forEach(runIds.slice(cursor, cursor + limit), loadListItem));
        return {
          runs,
          nextCursor: cursor + runs.length < total ? cursor + runs.length : null,
          total,
        } satisfies OrchestratorMcpListPipelineRunsResult;
      },
    ),
    continuePipeline: Effect.fn("OrchestratorMcpService.continuePipeline")(
      function* (scope, input) {
        const { parent, limits } = yield* loadCaller(scope, ["runs"]);
        const existing = yield* pipelines
          .getRun(input.runId)
          .pipe(Effect.mapError(pipelineFailure));
        yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
        const isCoordinator = isRunCoordinator(parent, existing);
        if (
          existing.pauseReason === "awaiting_continue" &&
          existing.createdBy === "user" &&
          !isCoordinator
        ) {
          return yield* failure(
            "invalid_request",
            "The user started this run and set this pause, so only they can continue it. Tell the user it is waiting for them.",
          );
        }
        // The run's steps were clamped to whoever started it, so its coordinator may run them all.
        // Another caller launches them for itself.
        yield* assertPipelineWithinLimits(
          limits,
          isCoordinator ? [] : existing.definition.steps.slice(input.stepIndex),
        );
        const { run } = yield* pipelines
          .continueRun({ runId: input.runId, stepIndex: input.stepIndex })
          .pipe(Effect.mapError(pipelineFailure));
        return pipelineRunSummary(scope.environmentId, run);
      },
    ),
    cancelPipeline: Effect.fn("OrchestratorMcpService.cancelPipeline")(function* (scope, input) {
      const { parent } = yield* loadCaller(scope, ["runs"]);
      const existing = yield* pipelines.getRun(input.runId).pipe(Effect.mapError(pipelineFailure));
      yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
      const { run } = yield* pipelines
        .cancel({ runId: input.runId })
        .pipe(Effect.mapError(pipelineFailure));
      return pipelineRunSummary(scope.environmentId, run);
    }),
    rerunPipelineStep: Effect.fn("OrchestratorMcpService.rerunPipelineStep")(
      function* (scope, input) {
        const { parent, limits } = yield* loadCaller(scope, ["runs"]);
        const existing = yield* pipelines
          .getRun(input.runId)
          .pipe(Effect.mapError(pipelineFailure));
        yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
        // The run's steps were clamped to whoever started it. Rerunning launches them for this caller.
        yield* assertPipelineWithinLimits(limits, existing.definition.steps.slice(input.stepIndex));
        const { run } = yield* pipelines
          .rerunFromStep({ runId: input.runId, stepIndex: input.stepIndex })
          .pipe(Effect.mapError(pipelineFailure));
        return pipelineRunSummary(scope.environmentId, run);
      },
    ),
    revisePipelineStep: Effect.fn("OrchestratorMcpService.revisePipelineStep")(
      function* (scope, input) {
        const { parent, limits } = yield* loadCaller(scope, ["runs"]);
        const existing = yield* pipelines
          .getRun(input.runId)
          .pipe(Effect.mapError(pipelineFailure));
        yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
        if (parent !== undefined && (yield* isWithinRunStep(parent, existing.id))) {
          return yield* failure(
            "invalid_request",
            "A step of a run cannot send feedback to its own run. Say what you found in your reply or hand off; the user or the run's coordinator decides.",
          );
        }
        const isCoordinator = isRunCoordinator(parent, existing);
        // The run's steps were clamped to whoever started it, so its coordinator may redo them all.
        // Another caller redoes them for itself, including in step threads the user raised since.
        yield* assertPipelineWithinLimits(
          limits,
          isCoordinator ? [] : existing.definition.steps.slice(input.stepIndex),
        );
        if (!isCoordinator) {
          for (const step of existing.steps.slice(input.stepIndex)) {
            if (step.childThreadId === null) continue;
            const shell = yield* threadManagement
              .getThreadShell(step.childThreadId)
              .pipe(Effect.mapError(threadManagementFailure));
            if (shell !== null && shell.deletedAt === null) {
              yield* resolveRuntimeMode(limits.runtimeMode, shell.runtimeMode);
            }
          }
        }
        const { run } = yield* pipelines
          .reviseStep({
            runId: input.runId,
            stepIndex: input.stepIndex,
            feedback: input.feedback,
            author: isCoordinator ? "coordinator" : "agent",
          })
          .pipe(Effect.mapError(pipelineFailure));
        return pipelineRunSummary(scope.environmentId, run);
      },
    ),
    handoffPipelineStep: Effect.fn("OrchestratorMcpService.handoffPipelineStep")(
      function* (scope, input) {
        yield* requireCapability(scope);
        const threadScope = yield* requireThreadScope(scope, "handoff_pipeline_step");
        const threadId = threadScope.thread.threadId;
        const shell = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(Effect.mapError(threadManagementFailure));
        const pipeline = shell?.pipeline;
        if (pipeline === undefined || pipeline.stepId === null) {
          return yield* failure(
            "invalid_request",
            "This thread is not a pipeline step, so there is nothing to hand off. Report your result in your reply instead.",
          );
        }
        const { run } = yield* pipelines
          .handoffStep({ runId: pipeline.runId, threadId, output: input.output })
          .pipe(Effect.mapError(pipelineFailure));
        const step = run.steps.find((candidate) => candidate.childThreadId === threadId);
        const stepIndex = step?.index ?? run.currentStepIndex;
        const last = stepIndex + 1 >= run.steps.length;
        return {
          runId: run.id,
          stepIndex,
          next: last
            ? "Handed off. End your turn now with a short summary; the run finishes when your turn ends."
            : "Handed off. End your turn now with a short summary; the next step starts when your turn ends. Calling this again replaces the output.",
        };
      },
    ),
    escalateToPipelineCoordinator: Effect.fn(
      "OrchestratorMcpService.escalateToPipelineCoordinator",
    )(function* (scope, input) {
      yield* requireCapability(scope);
      const threadScope = yield* requireThreadScope(scope, "escalate_to_pipeline_coordinator");
      const threadId = threadScope.thread.threadId;
      const shell = yield* threadManagement
        .getThreadShell(threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      const pipeline = shell?.pipeline;
      if (shell === null || pipeline === undefined || pipeline.stepId === null) {
        return yield* failure(
          "invalid_request",
          "This thread is not a pipeline step, so it has no run coordinator to hand a request to. Do the work the user asked for, or ask them how to proceed.",
        );
      }
      const run = yield* pipelines.getRun(pipeline.runId).pipe(Effect.mapError(pipelineFailure));
      const coordinator = yield* threadManagement
        .getThreadShell(run.parentThreadId)
        .pipe(Effect.mapError(threadManagementFailure));
      // Starting a coordinator turn must not run broader than this step, as with t3_thread_send.
      // A missing or archived coordinator falls through to the runner's own error.
      if (
        coordinator !== null &&
        coordinator.deletedAt === null &&
        coordinator.archivedAt === null
      ) {
        yield* assertTargetWithinLimits(shell, coordinator).pipe(
          Effect.mapError((error) =>
            failure(
              error.code,
              "The run's coordinator runs with broader permissions than this step, so this step cannot start it. Tell the user to message the coordinator themselves.",
            ),
          ),
        );
      }
      const { runId, coordinatorThreadId } = yield* pipelines
        .escalateToCoordinator({
          runId: pipeline.runId,
          threadId,
          stepLink: formatThreadLink({ environmentId: scope.environmentId, threadId }),
          request: input.request,
          reason: input.reason,
        })
        .pipe(Effect.mapError(pipelineFailure));
      const link = formatThreadLink({
        environmentId: scope.environmentId,
        threadId: coordinatorThreadId,
      });
      return {
        runId,
        coordinatorThreadId,
        link,
        next: "The request is with the run's coordinator, which decides where it belongs. End your turn now without handing off, and tell the user briefly that the coordinator has it; name it by its `link`, verbatim. Do not do the work yourself.",
      };
    }),
    requestSecret: Effect.fn("OrchestratorMcpService.requestSecret")(function* (scope, input) {
      const { scope: threadScope, parent } = yield* loadThreadCaller(scope, "request_secret");
      const threadId = threadScope.thread.threadId;
      const run = ThreadManagementService.latestActiveRun(parent);
      if (
        run === undefined ||
        run.rootNodeId === null ||
        run.providerInstanceId !== threadScope.thread.providerInstanceId
      ) {
        return yield* failure(
          "parent_not_active",
          "Asking for a secret requires an active run owned by this MCP provider session.",
        );
      }
      if (
        input.fields !== undefined &&
        (input.value !== undefined || input.delivery === "secretRef")
      ) {
        return yield* failure(
          "invalid_request",
          '`fields` values are saved as files. Leave out `value` and `delivery: "secretRef"`.',
        );
      }
      const delivery = input.fields === undefined ? input.delivery : "file";
      // A secret the user already pasted needs no card: it goes straight to a file.
      if (input.value !== undefined) {
        if (input.delivery === "secretRef") {
          return yield* failure(
            "invalid_request",
            'A pasted `value` is saved as a file. Leave out `delivery: "secretRef"`.',
          );
        }
        const file = yield* secretRequests
          .savePasted({
            threadId,
            requestNamespace: scope.requestNamespace,
            requestKey: yield* requestKey(input.clientRequestId),
            value: input.value,
          })
          .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
        yield* Effect.annotateCurrentSpan({ "secret_request.status": "saved_pasted" });
        yield* Metrics.increment(Metrics.secretRequestsTotal, { status: "saved_pasted" });
        return { status: "saved" as const, file };
      }
      const runId = run.id;
      const nodeId = run.rootNodeId;
      const key = `${runId}:${yield* requestKey(input.clientRequestId)}`;
      const turnItemId = TurnItemId.make(
        `turn-item:secret-request:${stablePart(threadId)}:${stablePart(key)}`,
      );
      const record = (secretStatus: "pending" | "cancelled") =>
        threadManagement
          .dispatch({
            type: "secret_request.record",
            commandId: stableCommandId({
              scope,
              requestKey: key,
              operation: `secret-${secretStatus}`,
            }),
            threadId: threadId,
            runId,
            nodeId,
            turnItemId,
            label: input.label,
            reason: input.reason,
            ...(input.url === undefined ? {} : { url: input.url }),
            ...(input.placeholder === undefined ? {} : { placeholder: input.placeholder }),
            ...(delivery === "file" ? { delivery: "file" as const } : {}),
            ...(input.fields === undefined ? {} : { fields: input.fields }),
            secretStatus,
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "orchestration_error",
                `Could not record the secret request: ${errorMessage(error)}`,
              ),
            ),
          );
      // Only this call can hand the agent its ref, so the card must not
      // outlive it: a timeout, a failed wait or an aborted call closes it as
      // cancelled.
      const closeCard = record("cancelled").pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not close a secret request card", { error: error.message }),
        ),
      );

      const answered = yield* Effect.acquireUseRelease(
        record("pending"),
        () =>
          Effect.gen(function* () {
            while (true) {
              const projection = yield* threadManagement
                .getThreadRecords(threadId, ["runs", "turnItems"], {
                  turnItemTypes: ["secret_request"],
                  messageRoles: [],
                })
                .pipe(
                  Effect.mapError((error) =>
                    failure(
                      "orchestration_error",
                      `Unable to read the secret request: ${errorMessage(error)}`,
                    ),
                  ),
                );
              const item = projection.turnItems.find((candidate) => candidate.id === turnItemId);
              const current = projection.runs.find((candidate) => candidate.id === runId);
              if (item?.type === "secret_request" && item.secretStatus !== "pending") {
                if (item.secretStatus !== "cancelled") {
                  return { kind: "answered" as const, status: item.secretStatus };
                }
                return current !== undefined &&
                  !ThreadManagementService.isTerminalRunStatus(current.status) &&
                  current.rootNodeId === nodeId
                  ? { kind: "cancelled_in_run" as const }
                  : { kind: "cancelled" as const };
              }
              if (
                current === undefined ||
                ThreadManagementService.isTerminalRunStatus(current.status)
              ) {
                yield* record("cancelled");
                return { kind: "cancelled" as const };
              }
              // A steering restart replaced the run's root, so this request belonged to
              // the superseded attempt: its card can never be answered into that attempt,
              // and the call must stop blocking the agent's turn.
              if (current.rootNodeId !== nodeId) {
                yield* record("cancelled");
                return { kind: "cancelled" as const };
              }
              yield* Effect.sleep(Duration.millis(SECRET_REQUEST_POLL_INTERVAL_MS));
            }
          }).pipe(
            Effect.timeoutOption(
              Duration.millis(
                Math.min(
                  input.timeoutMs ?? DEFAULT_SECRET_REQUEST_TIMEOUT_MS,
                  MAX_SECRET_REQUEST_TIMEOUT_MS,
                ),
              ),
            ),
          ),
        (_, exit) => (Exit.isSuccess(exit) && Option.isSome(exit.value) ? Effect.void : closeCard),
      );
      if (Option.isSome(answered) && answered.value.kind === "cancelled_in_run") {
        // Let fast steers reach the provider before returning cancelled; bounded so adapters
        // whose steer waits on tool return (ACP, Cursor) never stall.
        yield* threadManagement
          .awaitActiveSteerDelivery(threadId)
          .pipe(Effect.timeoutOption(Duration.millis(SECRET_REQUEST_STEER_DELIVERY_WAIT_MS)));
      }
      const status = Option.isSome(answered)
        ? answered.value.kind === "answered"
          ? answered.value.status
          : ("cancelled" as const)
        : yield* threadManagement
            .getThreadRecords(threadId, ["turnItems"], {
              turnItemTypes: ["secret_request"],
              messageRoles: [],
            })
            .pipe(
              Effect.map((records) => {
                const item = records.turnItems.find((candidate) => candidate.id === turnItemId);
                return item?.type === "secret_request" &&
                  (item.secretStatus === "saved" || item.secretStatus === "declined")
                  ? item.secretStatus
                  : ("timed_out" as const);
              }),
              Effect.orElseSucceed(() => "timed_out" as const),
            );
      yield* Effect.annotateCurrentSpan({ "secret_request.status": status });
      yield* Metrics.increment(Metrics.secretRequestsTotal, { status });
      if (status !== "saved") return { status, note: SECRET_REQUEST_UNSAVED_NOTE[status] };
      if (delivery === "file") {
        const saved = yield* secretRequests
          .saveToFile({ threadId, turnItemId })
          .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
        return { status, ...saved };
      }
      const secretRef = yield* secretRequests.savedRef({ threadId: threadId, turnItemId });
      if (Option.isNone(secretRef)) {
        return yield* failure(
          "orchestration_error",
          "The user saved the secret, but it could not be read. Ask again with a new clientRequestId.",
        );
      }
      return { status, secretRef: secretRef.value };
    }),

    capabilities: Effect.fn("OrchestratorMcpService.capabilities")(function* (scope, input = {}) {
      const { parent, limits } = yield* loadCaller(scope, []);
      const cwd = parent === undefined ? undefined : yield* parentWorkspaceCwd(parent);
      const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
      );
      const enabledForCaller = (provider: ServerProvider) =>
        parent === undefined ||
        resolveProjectProviderInstanceEnabled(
          settings,
          parent.thread.projectId,
          provider.instanceId,
        );
      const providerInstances = yield* Effect.serviceOption(
        ProviderInstanceRegistry.ProviderInstanceRegistry,
      );
      if (input.refresh === true) {
        yield* providerRegistry.invalidateModelCaches({ cwd, fresh: true });
        yield* providerRegistry.refresh();
        if (Option.isSome(providerInstances)) {
          const refreshedProviders = yield* loadProviders;
          const instances = yield* providerInstances.value.listInstances;
          yield* Effect.forEach(
            instances.filter(
              (instance) =>
                instance.refreshModels !== undefined &&
                refreshedProviders.some(
                  (provider) =>
                    provider.instanceId === instance.instanceId &&
                    provider.enabled &&
                    provider.installed,
                ),
            ),
            (instance) =>
              (instance.refreshModels?.() ?? Effect.void).pipe(
                Effect.ignore({ log: true }),
                Effect.andThen(providerRegistry.refreshInstance(instance.instanceId)),
              ),
            { concurrency: "unbounded", discard: true },
          );
        }
      }
      const cachedProviders = yield* loadProviders;
      // Periodic health checks need a client lease, so a headless or peer-driven host re-probes here.
      const unhealthy =
        input.refresh === true
          ? []
          : cachedProviders.filter(
              (provider) =>
                provider.enabled &&
                provider.installed &&
                (provider.status === "error" || provider.auth.status === "unauthenticated") &&
                enabledForCaller(provider) &&
                orchestrationCapableInstanceIds.has(provider.instanceId),
            );
      yield* Effect.forEach(
        unhealthy,
        (provider) => providerRegistry.refreshInstance(provider.instanceId),
        { concurrency: "unbounded", discard: true },
      );
      const machineProviders = unhealthy.length > 0 ? yield* loadProviders : cachedProviders;
      const toScan =
        cwd === undefined
          ? []
          : machineProviders.filter(
              (provider) =>
                provider.enabled &&
                (input.refresh === true ||
                  !provider.workspaceSnapshots?.some((snapshot) => snapshot.cwd === cwd)),
            );
      if (cwd !== undefined && toScan.length > 0) {
        if (input.refresh === true) {
          // `fresh: true` drops sibling snapshots for `cwd`; run it once first so concurrent scans don't drop each other.
          const [first, ...rest] = toScan;
          if (first !== undefined) {
            yield* scanWorkspace(first.instanceId, cwd, true);
          }
          if (rest.length > 0) {
            yield* Effect.forEach(
              rest,
              (provider) => scanWorkspace(provider.instanceId, cwd, false),
              {
                concurrency: "unbounded",
                discard: true,
              },
            );
          }
        } else {
          yield* Effect.forEach(
            toScan,
            (provider) => scanWorkspace(provider.instanceId, cwd, false),
            {
              concurrency: "unbounded",
              discard: true,
            },
          );
        }
      }
      const providers = withWorkspaceModels(
        toScan.length > 0 ? yield* loadProviders : machineProviders,
        cwd,
      );
      const inherited = parent?.thread.modelSelection;
      const searchTerms =
        input.search?.normalize("NFD").toLowerCase().split(/\s+/).filter(Boolean) ?? [];
      return {
        parentThreadId: parent?.thread.id ?? null,
        inheritedProviderInstanceId: inherited?.instanceId ?? null,
        inheritedModel: inherited?.model ?? null,
        inheritedOptions:
          knownOptions(
            inherited?.options,
            providers
              .find((provider) => provider.instanceId === inherited?.instanceId)
              ?.models.find((model) => model.slug === inherited?.model)?.capabilities
              ?.optionDescriptors,
          ) ?? [],
        runtimeMode: limits.runtimeMode,
        interactionMode: limits.interactionMode,
        providers: providers.map((provider) => {
          // Snapshots list instances any project enables; delegate_task checks the caller's project.
          const constraints = providerConstraints(
            enabledForCaller(provider) ? provider : { ...provider, enabled: false },
            orchestrationCapableInstanceIds.has(provider.instanceId),
          );
          const isFavorite = (model: ServerProviderModel) =>
            (settings.favorites ?? []).some(
              (favorite) =>
                favorite.provider === provider.instanceId &&
                resolveModelFavoriteSlug([provider], favorite) === model.slug,
            );
          const { listed, omitted } = listCapabilityModels({
            provider,
            preferences: settings.providerModelPreferences?.[provider.instanceId],
            searchTerms,
            isPinned: (model) =>
              model.isCustom ||
              (inherited?.instanceId === provider.instanceId && inherited.model === model.slug) ||
              isFavorite(model),
          });
          return {
            providerInstanceId: provider.instanceId,
            driverKind: provider.driver,
            displayName: provider.displayName ?? null,
            models: listed.map((model) => {
              const options = model.capabilities?.optionDescriptors ?? [];
              return {
                id: model.slug,
                ...(model.name.toLowerCase() === model.slug.toLowerCase()
                  ? {}
                  : { label: model.name }),
                ...(options.length === 0 ? {} : { options: options.map(capabilityModelOption) }),
                ...(isFavorite(model) ? { favorite: true as const } : {}),
              };
            }),
            ...(omitted === 0 ? {} : { omittedModels: omitted }),
            ...(provider.supportedRuntimeModes === undefined ||
            provider.supportedRuntimeModes.length === 0
              ? {}
              : { runtimeModes: [...provider.supportedRuntimeModes] }),
            canRunChildTask: constraints.length === 0,
            canRunCrossProviderChildTask: constraints.length === 0,
            constraints: [...constraints],
          };
        }),
        features: {
          appOwnedSubagents: true,
          asyncPolling: true,
          cancellation: true,
          batchThreadCreation: true,
          threadManagement: true,
          incrementalThreadRead: true,
          scheduledTasks: true,
          maxBatchThreads: 20,
        },
      };
    }),
    delegateTask: Effect.fn("OrchestratorMcpService.delegateTask")(function* (callerScope, input) {
      const title = firstLineTitle(input.title);
      const environmentId =
        input.target === undefined
          ? undefined
          : PeerForwarding.remoteTarget(callerScope, input.target.environmentId);
      if (input.target !== undefined && environmentId !== undefined) {
        yield* requireCapability(callerScope);
        const scope = yield* requireThreadScope(callerScope, "delegate_task");
        // The task's child runs as an ordinary thread there; this thread keeps the task.
        const { taskId } = yield* remoteDelegation.delegate(scope, {
          ...input,
          ...(title === undefined ? {} : { title }),
          target: { ...input.target, environmentId },
        });
        return yield* input.mode === "wait"
          ? awaitTask(scope, taskId, taskId, input.timeoutMs)
          : readTask(scope, taskId, false, true);
      }
      const { scope, parent } = yield* loadThreadCaller(callerScope, "delegate_task");
      if (
        input.target?.projectId !== undefined &&
        input.target.projectId !== parent.thread.projectId
      ) {
        return yield* failure(
          "invalid_request",
          "A local task runs in this thread's project. Omit target.projectId, or pass target.environmentId to run it in that environment's project.",
        );
      }
      const parentRun =
        ThreadManagementService.latestActiveRun(parent) ??
        (yield* backgroundSubagentRun(scope, parent.thread.id));
      if (
        parentRun === undefined ||
        parentRun.rootNodeId === null ||
        parentRun.providerInstanceId !== scope.thread.providerInstanceId
      ) {
        return yield* failure(
          "parent_not_active",
          "Delegated tasks require an active run owned by this MCP provider session.",
        );
      }
      const providers = yield* loadProviders;
      const key = yield* requestKey(input.clientRequestId);
      const commandId = stableCommandId({
        scope,
        requestKey: key,
        operation: "delegate-task",
      });
      const isRetryOfAcceptedDelegation = yield* threadManagement.hasReceipt(commandId);
      const target = yield* resolveTargetRechecking({
        parent,
        target: input.target,
        providers,
        cwd: yield* parentWorkspaceCwd(parent),
        skipProjectEnablementFilter: isRetryOfAcceptedDelegation,
        skipAgentModeRefusal: isRetryOfAcceptedDelegation,
      });
      const runtimeMode = yield* resolveRuntimeMode(
        parent.thread.runtimeMode,
        input.runtimeMode,
        target,
      );
      const interactionMode = yield* resolveInteractionMode(
        parent.thread.interactionMode,
        input.interactionMode,
      );
      let workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined;
      if (
        input.isolation === "worktree" &&
        !isRetryOfAcceptedDelegation &&
        (yield* threadLaunch.isNonGitProject(parent.thread.projectId))
      ) {
        const repositories = yield* threadLaunch
          .childWorktreeRepositories({
            projectId: parent.thread.projectId,
            parentWorktreePath: parent.thread.worktreePath,
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "invalid_request",
                `${error.detail} Use isolation "shared" to work in the parent's folder.`,
              ),
            ),
          );
        // A plain project folder has no commit of its own: each repository starts from the
        // parent's branch where it has it, and `HEAD` leaves it on its default branch.
        workspaceStrategy = {
          type: "worktree",
          baseRef: parent.thread.branch ?? "HEAD",
          ...(repositories === undefined ? {} : { repositories }),
        };
      } else if (input.isolation === "worktree" && !isRetryOfAcceptedDelegation) {
        const project = yield* requireProject(parent.thread.projectId);
        workspaceStrategy = yield* worktreeStrategyFromCheckout({
          project,
          checkoutPath: parent.thread.worktreePath,
          branch: parent.thread.branch,
          unresolvedMessage: "Unable to resolve the parent checkout commit.",
          outsideProjectMessage: (where) =>
            `Isolation "worktree" creates the child checkout in ${where}, which does not contain the parent checkout's commit. Use isolation "shared" to work in the parent's checkout.`,
        });
      }
      const parentNodeId = parentRun.rootNodeId;
      // The command commits the child's preparing run, which only this call
      // prepares, so a caller that goes away must not stop it in between.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // ThreadManagementService.dispatch is the chokepoint for this command
          // type's own enablement check, using the same command id and its
          // receipt-replay exemption, so no separate assert runs here.
          const result = yield* threadManagement
            .dispatch({
              type: "delegated_task.request",
              createdBy: "agent",
              creationSource: "mcp",
              commandId,
              parentThreadId: scope.thread.threadId,
              parentRunId: parentRun.id,
              parentNodeId,
              task: taskPrompt(input),
              ...(title === undefined ? {} : { title }),
              modelSelection: target.modelSelection,
              runtimeMode,
              interactionMode,
              ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
              // Async delegations wake the parent on every child terminal; wait
              // delegations deliver through the blocking tool call until `awaitTask`
              // gives up the wait (timeout, cancelled call) and upgrades the wake.
              completionWake: input.mode === "wait" ? "settled_only" : "always",
            })
            .pipe(
              Effect.mapError((error) =>
                error._tag === "ThreadManagementProviderInstanceDisabledError"
                  ? threadManagementFailure(error)
                  : failure(
                      "orchestration_error",
                      `Unable to create delegated task: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                    ),
              ),
            );
          const taskEvent = result.storedEvents.find(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.origin === "app_owned",
          );
          if (taskEvent?.event.type !== "subagent.updated") {
            return yield* failure(
              "orchestration_error",
              "Delegated task command did not produce a task projection.",
            );
          }
          const taskId = taskEvent.event.payload.id;
          const childThreadId = taskEvent.event.payload.childThreadId;
          const childRunEvent = result.storedEvents.find(
            (stored) =>
              stored.event.type === "run.created" && stored.event.threadId === childThreadId,
          );
          if (
            childThreadId !== null &&
            childRunEvent?.event.type === "run.created" &&
            childRunEvent.event.payload.workspacePreparation !== undefined
          ) {
            yield* threadLaunch.prepareRun({
              commandId,
              threadId: childThreadId,
              runId: childRunEvent.event.payload.id,
            });
          }
          return yield* input.mode === "wait"
            ? awaitTask(scope, taskId, key, input.timeoutMs, restore)
            : restore(readTask(scope, taskId, false, true));
        }),
      );
    }),
    taskStatus: Effect.fn("OrchestratorMcpService.taskStatus")(function* (callerScope, taskId) {
      const scope = yield* requireThreadScope(callerScope, "task_status");
      return yield* readTask(scope, taskId, false, true);
    }),
    cancelTask: Effect.fn("OrchestratorMcpService.cancelTask")(function* (callerScope, input) {
      const scope = yield* requireThreadScope(callerScope, "task_cancel");
      const current = yield* readTask(scope, input.taskId);
      const childThreadId = current.childThreadId;
      if (childThreadId === null) {
        // The task runs in a linked environment: its thread there is stopped through the link.
        const subagents = yield* loadTasks(scope.thread.threadId, [input.taskId]);
        const remoteTask = subagents.find(
          (task) =>
            task.id === input.taskId &&
            task.origin === "app_owned" &&
            task.remoteChild !== undefined,
        );
        if (remoteTask === undefined) {
          return yield* taskNotFound(scope, input.taskId);
        }
        return yield* remoteDelegation.cancel(scope, remoteTask, input);
      }
      const key = yield* requestKey(input.clientRequestId);
      const parentProjection = yield* loadThreadRecords(scope.thread.threadId, []);
      // Cancelling stops the child and every task under it, each a write to a
      // thread its user may have raised above the parent's modes since it was
      // delegated. All of them are checked before anything is stopped.
      const assertStoppable = Effect.fn("OrchestratorMcpService.assertStoppable")(function* (
        threadId: ThreadId,
      ): Effect.fn.Return<void, OrchestratorMcpFailure> {
        const shell = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(Effect.mapError(threadManagementFailure));
        if (shell !== null && shell.deletedAt === null) {
          yield* resolveRuntimeMode(parentProjection.thread.runtimeMode, shell.runtimeMode);
          yield* resolveInteractionMode(
            parentProjection.thread.interactionMode,
            shell.interactionMode,
          );
        }
        const childThreadIds = yield* threadManagement
          .listAppOwnedChildThreadIds(threadId)
          .pipe(Effect.mapError(threadManagementFailure));
        for (const childThreadId of childThreadIds) {
          yield* assertStoppable(childThreadId);
        }
      });
      yield* assertStoppable(childThreadId);
      const parentTask = (yield* loadTasks(scope.thread.threadId, [input.taskId])).find(
        (task) => task.id === input.taskId && task.origin === "app_owned",
      );
      const disposeCompletionDelivery =
        parentTask?.completionDelivery?.state === "disposed"
          ? Effect.void
          : threadManagement
              .dispatch({
                type: "delegated_task.completion-delivery.dispose",
                commandId: stableCommandId({
                  scope,
                  requestKey: key,
                  operation: "cancel-task-completion-delivery",
                }),
                parentThreadId: scope.thread.threadId,
                taskId: input.taskId,
              })
              .pipe(
                Effect.asVoid,
                Effect.mapError((error) =>
                  failure(
                    "orchestration_error",
                    `Unable to dispose delegated task ${input.taskId} completion delivery: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                  ),
                ),
              );
      const stopChild = Effect.gen(function* () {
        const commandId = stableCommandId({ scope, requestKey: key, operation: "cancel-task" });
        const reason = agentStopReason(input.reason);
        const command = {
          type: "thread.stop" as const,
          commandId,
          threadId: childThreadId,
          stopDelegatedTasks: false,
          reason,
        };
        yield* threadManagement
          .cancelDelegatedTask({
            parentThreadId: scope.thread.threadId,
            taskId: input.taskId,
            command,
            stopDescendants: (remoteDispatch) =>
              threadManagement.stopDelegatedTasks({
                threadId: childThreadId,
                commandId,
                reason,
                remoteDispatch,
              }),
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "task_not_cancellable",
                `Unable to stop delegated task ${input.taskId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
              ),
            ),
          );
        const stopped = yield* threadManagement
          .getThreadRecords(childThreadId, ["runs", "messages"], { messageRoles: ["user"] })
          .pipe(Effect.mapError(threadManagementFailure));
        const parentMessageIds = new Set(
          stopped.messages
            .filter((message) => message.senderThreadId === scope.thread.threadId)
            .map((message) => message.id),
        );
        for (const run of stopped.runs) {
          if (
            run.status !== "queued" ||
            (run.delegatedTaskId !== input.taskId &&
              run.id !== current.childRunId &&
              !parentMessageIds.has(run.userMessageId))
          )
            continue;
          // Stop preserves the queue for Resume. Cancelling a task must also
          // remove its queued turns, including the parent's follow-ups and held ones.
          yield* threadManagement
            .dispatch({
              type: "queued-run.cancel",
              commandId: stableCommandId({
                scope,
                requestKey: key,
                operation: `cancel-task-queued-run:${run.id}`,
              }),
              threadId: childThreadId,
              runId: run.id,
            })
            .pipe(Effect.mapError(threadManagementFailure));
        }
      });
      // Checked above; a user raising one of these threads meanwhile is
      // caught again under that thread's lock, which leaves it running.
      const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
      const stopWithinLimit = stopChild.pipe(
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: parentProjection.thread.runtimeMode,
          interactionMode: parentProjection.thread.interactionMode,
          refused,
        }),
        Effect.catch((error) =>
          Effect.flatMap(Ref.get(refused), (refusal) =>
            Effect.fail(
              refusal === undefined
                ? error
                : failure(
                    refusal.mode === "runtime"
                      ? "runtime_mode_escalation_denied"
                      : "interaction_mode_escalation_denied",
                    `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this thread's; its user changed it while the task was being cancelled.`,
                  ),
            ),
          ),
        ),
      );
      // A follow-up that lost its child run stays running on the parent, while its
      // status here comes from the child's last run. Stop on the parent cancels that task.
      const cancelOrphan = Effect.gen(function* () {
        if (parentTask?.runId == null || !isOrchestrationV2WorkActive(parentTask.status))
          return false;
        yield* threadManagement.dispatch({
          type: "subagent.stop",
          commandId: stableCommandId({
            scope,
            requestKey: key,
            operation: "cancel-task-orphan",
          }),
          threadId: scope.thread.threadId,
          runId: parentTask.runId,
          subagentId: parentTask.id,
        });
        const { subagents } = yield* threadManagement.getThreadRecords(
          scope.thread.threadId,
          ["subagents"],
          { subagentIds: [input.taskId] },
        );
        return subagents.some((task) => task.id === input.taskId && task.status === "cancelled");
      }).pipe(Effect.mapError(threadManagementFailure));
      if (isTerminalTaskStatus(current.status)) {
        // The child can still run work for another turn, so it is stopped either way.
        yield* stopWithinLimit;
        const cancelled = yield* cancelOrphan;
        yield* disposeCompletionDelivery;
        return {
          taskId: input.taskId,
          status: cancelled ? "cancelled" : current.status,
        } satisfies OrchestratorMcpTaskCancelResult;
      }
      const child = yield* loadThreadRecords(childThreadId, ["runs"]);
      if (
        current.workState !== "waiting_for_children" &&
        ThreadManagementService.latestActiveRun(child) === undefined &&
        !child.runs.some(
          (run) =>
            run.status === "queued" &&
            (run.delegatedTaskId === input.taskId || run.id === current.childRunId),
        )
      ) {
        if (yield* cancelOrphan) return { taskId: input.taskId, status: "cancelled" };
        return yield* failure(
          "task_not_cancellable",
          `Delegated task ${input.taskId} has no interruptible child run.`,
        );
      }
      yield* stopWithinLimit;
      yield* disposeCompletionDelivery.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestrator-mcp.cancel-task.delivery-dispose-failed", {
            taskId: input.taskId,
            cause,
          }),
        ),
      );
      return {
        taskId: input.taskId,
        status: "cancel_requested",
      };
    }),
    createThreads: Effect.fn("OrchestratorMcpService.createThreads")(
      function* (callerScope, input) {
        const { scope, parent } = yield* loadThreadCaller(callerScope, "create_threads");
        const parentRun = ThreadManagementService.latestActiveRun(parent);
        if (
          parentRun === undefined ||
          parentRun.rootNodeId === null ||
          parentRun.providerInstanceId !== scope.thread.providerInstanceId
        ) {
          return yield* failure(
            "parent_not_active",
            "Thread creation requires an active run owned by this MCP provider session.",
          );
        }
        const parentNodeId = parentRun.rootNodeId;
        const providers = yield* loadProviders;
        const cwd = yield* parentWorkspaceCwd(parent);
        const key = yield* requestKey(input.clientRequestId);
        const created = yield* Effect.forEach(
          input.threads,
          (request, index) =>
            Effect.gen(function* () {
              const commandId = stableCommandId({
                scope,
                requestKey: key,
                operation: "create-thread",
                index,
              });
              const threadId = stableThreadId({
                scope,
                requestKey: key,
                index,
              });
              const isRetryOfAcceptedCreation = yield* threadManagement.hasReceipt(commandId);
              const committedThread = isRetryOfAcceptedCreation
                ? yield* threadManagement
                    .getThreadShell(threadId)
                    .pipe(Effect.mapError(threadManagementFailure))
                : null;
              const target = yield* resolveTargetRechecking({
                parent,
                target:
                  committedThread === null
                    ? request.target
                    : {
                        ...request.target,
                        providerInstanceId: committedThread.modelSelection.instanceId,
                      },
                providers,
                cwd,
                skipProjectEnablementFilter: isRetryOfAcceptedCreation,
                skipAgentModeRefusal: isRetryOfAcceptedCreation,
              });
              const runtimeMode = yield* resolveRuntimeMode(
                parent.thread.runtimeMode,
                request.runtimeMode,
                target,
              );
              const interactionMode = yield* resolveInteractionMode(
                parent.thread.interactionMode,
                request.interactionMode,
              );
              yield* assertTargetEnabledForProject(parent, commandId, target);
              const title = threadTitle({
                parentTitle: parent.thread.title,
                prompt: request.prompt,
                title: request.title,
                index,
              });
              const initialMessage =
                request.prompt === undefined
                  ? undefined
                  : {
                      senderThreadId: scope.thread.threadId,
                      messageId: stableMessageId({
                        scope,
                        requestKey: key,
                        index,
                      }),
                      text: request.prompt,
                      attachments: [],
                    };
              const created = yield* threadManagement
                .dispatch({
                  type: "thread.create",
                  createdBy: "agent",
                  creationSource: "mcp",
                  commandId,
                  threadId,
                  projectId: parent.thread.projectId,
                  title,
                  ...(request.title?.trim() ? { titleRenamed: true } : {}),
                  modelSelection: target.modelSelection,
                  runtimeMode,
                  interactionMode,
                  branch: parent.thread.branch,
                  worktreePath: parent.thread.worktreePath,
                  ...(parent.thread.toolOverrides === undefined
                    ? {}
                    : { toolOverrides: parent.thread.toolOverrides }),
                  ...(parent.thread.linkOrigin === undefined
                    ? {}
                    : { linkOrigin: parent.thread.linkOrigin }),
                  ...(initialMessage === undefined ? {} : { initialMessage }),
                })
                .pipe(
                  Effect.mapError((error) =>
                    failure(
                      "orchestration_error",
                      `Unable to create thread ${index + 1}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                    ),
                  ),
                );
              // A receipt can appear after target resolution; use the committed thread's selection.
              const resolvedModelSelection = (yield* threadManagement
                .getThreadRecords(threadId, [])
                .pipe(Effect.mapError(threadManagementFailure))).thread.modelSelection;
              // A replayed creation that carried no prompt has no run yet.
              if (
                initialMessage !== undefined &&
                !created.storedEvents.some(({ event }) => event.type === "run.created")
              ) {
                const currentParent = (yield* loadThreadRecords(scope.thread.threadId, [])).thread;
                const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
                yield* threadManagement
                  .dispatch({
                    ...initialMessage,
                    type: "message.dispatch",
                    createdBy: "agent",
                    creationSource: "mcp",
                    commandId: stableCommandId({
                      scope,
                      requestKey: key,
                      operation: "dispatch-thread",
                      index,
                    }),
                    threadId,
                    modelSelection: resolvedModelSelection,
                    dispatchMode: { type: "start_immediately" },
                  })
                  .pipe(
                    Effect.provideService(DispatchModeLimit, {
                      runtimeMode: currentParent.runtimeMode,
                      interactionMode: currentParent.interactionMode,
                      refused,
                    }),
                    Effect.mapError((error) =>
                      error._tag === "ThreadManagementProviderInstanceDisabledError"
                        ? threadManagementFailure(error)
                        : failure(
                            "orchestration_error",
                            `Unable to start thread ${index + 1}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                          ),
                    ),
                    Effect.catch((error) =>
                      Effect.flatMap(Ref.get(refused), (refusal) =>
                        Effect.fail(
                          refusal === undefined
                            ? error
                            : failure(
                                refusal.mode === "runtime"
                                  ? "runtime_mode_escalation_denied"
                                  : "interaction_mode_escalation_denied",
                                `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this thread's.`,
                              ),
                        ),
                      ),
                    ),
                  );
              }
              const projection = yield* loadThreadRecords(threadId, ["runs"]);
              const run = projection.runs.at(-1);
              yield* threadManagement
                .dispatch({
                  type: "thread.created.record",
                  commandId: stableCommandId({
                    scope,
                    requestKey: key,
                    operation: "record-created-thread",
                    index,
                  }),
                  parentThreadId: scope.thread.threadId,
                  parentRunId: parentRun.id,
                  parentNodeId,
                  targetThreadId: threadId,
                  targetRunId: run?.id ?? null,
                })
                .pipe(
                  Effect.mapError((error) =>
                    failure(
                      "orchestration_error",
                      `Unable to record thread ${index + 1} in the parent timeline: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                    ),
                  ),
                );
              // A retry leaves the thread's group to the user. One that raced the first call
              // only shows as a replay.
              if (!isRetryOfAcceptedCreation && !created.replayed)
                yield* SpawnGroup.groupSpawnedThread(
                  scope,
                  threadManagement,
                  scope.thread.threadId,
                  (group) => SpawnGroup.joinSpawnGroup(threadManagement, threadId, group),
                );
              return {
                threadId,
                link: formatThreadLink(
                  { environmentId: scope.environmentId, threadId },
                  projection.thread.title,
                ),
                runId: run?.id ?? null,
                status: run?.status ?? "idle",
                title: projection.thread.title,
                createdBy: projection.thread.createdBy,
                creationSource: projection.thread.creationSource,
                providerInstanceId: resolvedModelSelection.instanceId,
                model: resolvedModelSelection.model,
              } satisfies OrchestratorMcpCreatedThread;
            }),
          { concurrency: 1 },
        );
        return { threads: created };
      },
    ),
    listThreads: Effect.fn("OrchestratorMcpService.listThreads")(function* (scope, input) {
      const { parent } = yield* loadCaller(scope, []);
      const projectId = input.allProjects
        ? null
        : yield* resolveProjectTarget(
            parent,
            input.projectId,
            "Pass projectId, or allProjects: true for every project. This MCP client is not running inside a T3 thread.",
          );
      if (!input.allProjects && input.projectId !== undefined) {
        yield* requireProject(input.projectId);
      }
      const listFailure = (error: unknown) =>
        failure("orchestration_error", `Unable to list threads: ${errorMessage(error)}`);
      // An empty list is no filter: clients that fill every optional field send `[]`.
      const statuses =
        input.statuses === undefined || input.statuses.length === 0
          ? null
          : new Set(input.statuses);
      const projectThreads = yield* threadManagement
        .listProjectThreads({
          projectId: projectId ?? undefined,
          includeSubagents: input.includeSubagents !== false,
          // The index can rule out inactive threads. Shells still determine the exact status.
          liveCandidatesOnly:
            statuses !== null &&
            [...statuses].every((status) => LIVE_LISTED_THREAD_STATUSES.has(status)),
        })
        .pipe(Effect.mapError(listFailure));
      const nowMs = yield* Clock.currentTimeMillis;
      const titleContains = input.titleContains?.normalize("NFC").toLocaleLowerCase();
      const candidates = projectThreads
        .filter(
          (thread) =>
            input.settled === undefined || threadSettlement(thread).settled === input.settled,
        )
        .filter(
          (thread) =>
            titleContains === undefined ||
            thread.title.normalize("NFC").toLocaleLowerCase().includes(titleContains),
        )
        // Only a snooze that ends later can hold, so the rest skip building a shell.
        .filter(
          (thread) =>
            input.snoozed !== true ||
            (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs),
        );
      // Shells are the costly part, so build them only for the threads the page needs.
      const shellsOf = (threads: ReadonlyArray<{ readonly id: ThreadId }>) =>
        threads.length === 0
          ? Effect.succeed([])
          : threadManagement
              .getShellSnapshot({ location: "active", threadIds: threads.map(({ id }) => id) })
              .pipe(
                Effect.map((snapshot) => {
                  const shellsById = new Map(snapshot.threads.map((shell) => [shell.id, shell]));
                  return threads.flatMap(({ id }) => shellsById.get(id) ?? []);
                }),
                Effect.mapError(listFailure),
              );
      const cursor = input.cursor ?? 0;
      const limit = input.limit ?? DEFAULT_THREAD_LIST_LIMIT;
      let page: ReadonlyArray<OrchestrationV2ThreadShell>;
      let total: number;
      if (statuses === null && input.snoozed === undefined) {
        total = candidates.length;
        page = yield* shellsOf(candidates.slice(cursor, cursor + limit));
      } else {
        // Status and snooze state are derived from the shell.
        const filtered = (yield* shellsOf(candidates))
          .filter((thread) => statuses === null || statuses.has(threadStatus(thread)))
          .filter(
            (thread) => input.snoozed === undefined || isSnoozed(thread, nowMs) === input.snoozed,
          );
        total = filtered.length;
        page = filtered.slice(cursor, cursor + limit);
      }
      const nextCursor = cursor + limit < total ? cursor + limit : null;
      return {
        projectId,
        currentThreadId: parent?.thread.id ?? null,
        threads: page.map((shell) => listItemFromShell(scope, shell, nowMs)),
        nextCursor,
        total,
      } satisfies OrchestratorMcpThreadListResult;
    }),
    readThread: Effect.fn("OrchestratorMcpService.readThread")(function* (scope, input) {
      const requestedRunLimit =
        input.runLimit ??
        (input.itemId !== undefined || input.afterPosition !== undefined
          ? 0
          : DEFAULT_THREAD_RUN_LIMIT);
      const { parent, target, shell, runCount } = yield* loadReadableThread(
        scope,
        input.threadId,
        requestedRunLimit,
      );
      const view = input.view ?? "messages";
      const limit = input.limit ?? DEFAULT_THREAD_READ_LIMIT;
      const maxChars = input.maxCharsPerItem ?? DEFAULT_THREAD_ITEM_MAX_CHARS;
      const newestFirst = input.beforePosition !== undefined || input.afterPosition === undefined;
      const timeline = yield* threadManagement
        .getTimelinePage(shell.id, {
          ...(input.afterPosition === undefined ? {} : { afterPosition: input.afterPosition }),
          ...(newestFirst
            ? { beforePosition: input.beforePosition ?? Number.POSITIVE_INFINITY }
            : {}),
          limit,
          view,
          ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
        })
        .pipe(Effect.mapError(threadManagementFailure));
      const messageIdsByThread = new Map<ThreadId, Array<MessageId>>();
      for (const row of timeline.items) {
        if (row.item.type !== "user_message" && row.item.type !== "assistant_message") continue;
        const ids = messageIdsByThread.get(row.sourceThreadId) ?? [];
        ids.push(row.item.messageId);
        messageIdsByThread.set(row.sourceThreadId, ids);
      }
      const sourceMessages = yield* Effect.forEach(
        [...messageIdsByThread],
        ([threadId, messageIds]) =>
          threadManagement.getThreadRecords(threadId, ["messages"], { messageIds }).pipe(
            Effect.map((records) => [threadId, records.messages] as const),
            Effect.mapError(threadManagementFailure),
          ),
        { concurrency: 1 },
      );
      const messagesByThreadId = new Map(sourceMessages);
      const firstPage =
        input.afterPosition === undefined &&
        input.itemId === undefined &&
        (input.beforePosition === undefined || input.beforePosition >= timeline.totalItems);
      const thread = threadDetail(
        scope,
        target,
        runCount,
        timeline.totalItems,
        shell,
        yield* Clock.currentTimeMillis,
        firstPage,
      );
      const effectiveRunLimit = input.runLimit ?? (firstPage ? DEFAULT_THREAD_RUN_LIMIT : 0);
      const recentRuns =
        effectiveRunLimit === 0
          ? []
          : target.runs
              .toSorted((left, right) => right.ordinal - left.ordinal)
              .slice(0, effectiveRunLimit)
              .map((run) => threadRun(target, run));
      const { items, start } = timelineItemsWithinBudget(
        {
          thread,
          recentRuns,
          nextPosition: null,
          hasMore: false,
          ...(timeline.hasEarlier ? { earlierPosition: 0 } : {}),
          note: THREAD_READ_TRUNCATED_NOTE,
        },
        timeline.items.map((row) => ({
          row,
          maxChars,
          messagesByThreadId,
          ...(input.itemId === undefined ? {} : { textOffset: input.textOffset ?? 0 }),
        })),
        newestFirst,
      );
      const page = timeline.items.slice(start, start + items.length);
      const returnedRunIds = new Set(
        page.filter((row) => row.sourceThreadId === target.thread.id).map((row) => row.item.runId),
      );
      const tasks =
        parent === undefined
          ? []
          : directAppOwnedChildTasks(
              {
                thread: parent.thread,
                subagents: yield* loadTasks(
                  parent.thread.id,
                  directChildTaskIds(target, returnedRunIds),
                ),
              },
              target,
              returnedRunIds,
            );
      // A read past the end of an item's text shows the agent nothing to acknowledge.
      const readPastEnd = (input.textOffset ?? 0) > 0 && items.every((item) => !item.text);
      if (parent !== undefined && scope.thread !== undefined && tasks.length > 0 && !readPastEnd) {
        for (const task of tasks) {
          const transfer = taskResultTransfer(parent.thread.id, target, task);
          const resultRunId = transfer?.sourcePoint.runId ?? delegatedTaskRun(target, task)?.id;
          const resultRunIds = resultRunId === undefined ? [] : [resultRunId];
          const resultRecords = yield* threadManagement
            .getThreadRecords(target.thread.id, ["messages", "turnItems"], {
              messageRoles: ["assistant"],
              messageRunIds: resultRunIds,
              turnItemRunIds: resultRunIds,
              turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
            })
            .pipe(Effect.mapError(threadManagementFailure));
          if (
            pageIncludesTerminalTaskResult({
              parentThreadId: parent.thread.id,
              items,
              task,
              target: { ...target, ...resultRecords },
            })
          ) {
            yield* readTask(
              scope as McpThreadInvocationScope,
              task.id,
              false,
              true,
              "thread-read-acknowledge",
            );
          }
        }
      }
      const earlierPosition =
        timeline.hasEarlier || start > 0 ? (items[0]?.position ?? null) : null;
      if (!readPastEnd) observe?.(view === "messages" ? "agentMessages" : "agentActivity", page);
      return {
        thread,
        recentRuns,
        items,
        nextPosition: items.at(-1)?.position ?? null,
        hasMore: timeline.hasMore || (!newestFirst && items.length < timeline.items.length),
        ...(earlierPosition === null ? {} : { earlierPosition }),
        ...(items.some((item) => item.textTruncated) ? { note: THREAD_READ_TRUNCATED_NOTE } : {}),
      } satisfies OrchestratorMcpThreadReadResult;
    }),
    sendToThread: Effect.fn("OrchestratorMcpService.sendToThread")(function* (scope, input) {
      const { parent, limits, target } = yield* loadScopedThread(scope, input.threadId, ["runs"]);
      yield* assertLiveCallerForOtherThread(scope, parent, target);
      yield* assertTargetWithinLimits(limits, target.thread, scope.client);
      yield* assertSendableThread(target.thread, parent?.thread.id);

      const mode = input.mode ?? "auto";
      const key = yield* requestKey(input.clientRequestId);
      const messageId = stableOperationMessageId({
        scope,
        requestKey: key,
        operation: "thread-send",
      });
      const result = yield* threadManagement
        .sendToThread({
          projectId: target.thread.projectId,
          commandId: stableCommandId({
            scope,
            requestKey: key,
            operation: "thread-send",
          }),
          threadId: input.threadId,
          ...(parent === undefined ? {} : { senderThreadId: parent.thread.id }),
          // A linked environment's agent has no thread here; the link names it.
          ...(parent === undefined && scope.client?.senderThread !== undefined
            ? { linkedSender: scope.client.senderThread }
            : {}),
          messageId,
          text: input.message,
          attachments: [],
          mode,
          ...(input.freshContext ? { freshContext: true } : {}),
          ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(
          Effect.mapError((error) =>
            isThreadManagementError(error)
              ? threadManagementFailure(error)
              : error._tag === "OrchestratorSteerBlockedByQuestionError" ||
                  error._tag === "OrchestratorSubagentThreadReadOnlyError"
                ? failure("thread_not_sendable", error.message)
                : failure(
                    "orchestration_error",
                    `Unable to send to thread ${input.threadId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                  ),
          ),
        );
      return {
        threadId: input.threadId,
        link: threadLinkFor(scope, input.threadId, target.thread.title),
        messageId,
        runId: result.run.id,
        ...(result.run.delegatedTaskId === undefined ? {} : { taskId: result.run.delegatedTaskId }),
        status: result.run.status,
        delivery: result.delivery,
        ...(result.read === undefined ? {} : { read: result.read }),
        ...(result.run.status === "queued" && result.run.admissionWait !== undefined
          ? { admissionWait: result.run.admissionWait }
          : {}),
      } satisfies OrchestratorMcpThreadSendResult;
    }),
    waitForThread: Effect.fn("OrchestratorMcpService.waitForThread")(function* (scope, input) {
      const { parent, target } = yield* loadScopedThread(scope, input.threadId, []);
      // Older linked peers send 50 s wait slices and treat invalid_request as terminal.
      const timeoutMs =
        scope.client?.linked === true
          ? Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS))
          : yield* validateThreadWaitTimeoutMs(input.timeoutMs);
      const result = yield* freeingSlot(scope.thread?.threadId)(
        threadManagement.waitForThread({
          projectId: target.thread.projectId,
          threadId: input.threadId,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          timeoutMs,
          ...(input.untilDelegatedWorkSettled === true ? { untilDelegatedWorkSettled: true } : {}),
          ...(input.untilOutput === true ? { untilOutput: true } : {}),
        }),
      ).pipe(Effect.mapError(threadManagementFailure));
      const status = result.run === null ? "idle" : runOutcome(result.run);
      // A task's first run carries no task id; the child's untagged runs continue that task
      // until it has a result.
      const taskId =
        result.run?.delegatedTaskId ??
        (target.thread.forkedFrom?.type === "node" ? target.thread.forkedFrom.nodeId : undefined);
      const ownedTask =
        result.timedOut &&
        status !== "waiting" &&
        parent !== undefined &&
        taskId !== undefined &&
        (yield* loadTasks(parent.thread.id, [taskId])).some(
          (task) =>
            task.id === taskId &&
            task.origin === "app_owned" &&
            task.threadId === parent.thread.id &&
            task.childThreadId === input.threadId &&
            task.completionDelivery?.state !== "disposed" &&
            (result.run?.delegatedTaskId !== undefined || task.result === null),
        );
      // A child waiting on a question or approval needs an answer, not a wake.
      const childRequests = ownedTask
        ? (yield* threadManagement
            .getThreadRecords(input.threadId, ["runtimeRequests"])
            .pipe(Effect.mapError(threadManagementFailure))).runtimeRequests
        : [];
      const wakesCaller =
        ownedTask &&
        !childRequests.some(
          (request) => request.status === "pending" && request.responseCapability.type === "live",
        );
      return {
        threadId: input.threadId,
        runId: result.run?.id ?? null,
        status,
        timedOut: result.timedOut,
        ...(wakesCaller ? { next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT } : {}),
        ...(result.resultRun === undefined
          ? {}
          : {
              resultRun: { runId: result.resultRun.id, status: runOutcome(result.resultRun) },
            }),
        ...(result.run?.output === undefined ? {} : { output: result.run.output.value }),
      } satisfies OrchestratorMcpThreadWaitResult;
    }),
    interruptThread: Effect.fn("OrchestratorMcpService.interruptThread")(function* (scope, input) {
      const { parent, limits, target } = yield* loadScopedThread(scope, input.threadId, ["runs"]);
      yield* assertLiveCallerForOtherThread(scope, parent, target);
      yield* assertTargetWithinLimits(limits, target.thread, scope.client);
      const key = yield* requestKey(input.clientRequestId);
      // A peer from before `stop` drops it when decoding, so it interrupts
      // the run instead, as this call did then.
      if (input.stop === true) {
        const commandId = stableCommandId({ scope, requestKey: key, operation: "thread-stop" });
        const reason = agentStopReason(input.reason);
        // The cause goes to the log; the caller learns only that the stop failed.
        const stopFailed = (error: unknown) =>
          Effect.logWarning("orchestrator-mcp.thread-stop-failed", {
            threadId: input.threadId,
            error,
          }).pipe(
            Effect.andThen(
              Effect.fail(
                failure("orchestration_error", `Unable to stop thread ${input.threadId}.`),
              ),
            ),
          );
        const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
        const stopped = yield* Effect.gen(function* () {
          const stopped = yield* threadManagement.dispatch({
            type: "thread.stop",
            commandId,
            threadId: input.threadId,
            // Descendants are stopped below, under the same mode limit, not by the orchestrator.
            stopDelegatedTasks: false,
            reason,
          });
          // A retry with the same clientRequestId repeats only the stops that failed.
          yield* threadManagement.stopDelegatedTasks({
            threadId: input.threadId,
            commandId,
            reason,
          });
          return stopped;
        }).pipe(
          Effect.provideService(DispatchModeLimit, { ...limits, refused }),
          Effect.catch((error) =>
            Effect.flatMap(Ref.get(refused), (refusal) =>
              refusal === undefined
                ? stopFailed(error)
                : Effect.fail(
                    failure(
                      refusal.mode === "runtime"
                        ? "runtime_mode_escalation_denied"
                        : "interaction_mode_escalation_denied",
                      `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this caller's.`,
                    ),
                  ),
            ),
          ),
        );
        // The run this stop interrupted, from its own events, so a retry
        // reports the same run even if another has started since. Stop also
        // holds queued runs and marks runs it could not interrupt, with no
        // provider turn; neither is the run it interrupted.
        const interrupted = stopped.storedEvents.find(
          ({ event }) =>
            (event.type === "run.updated" && event.payload.status === "interrupted") ||
            (event.type === "turn-item.updated" &&
              event.payload.type === "run_interrupt_request" &&
              event.payload.providerTurnId !== null),
        )?.event.runId;
        return {
          threadId: input.threadId,
          runId: interrupted ?? null,
          status: interrupted === undefined ? "no_active_run" : "interrupt_requested",
        } satisfies OrchestratorMcpThreadInterruptResult;
      }
      const result = yield* threadManagement
        .interruptThread({
          projectId: target.thread.projectId,
          commandId: stableCommandId({
            scope,
            requestKey: key,
            operation: "thread-interrupt",
          }),
          threadId: input.threadId,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          reason: agentStopReason(input.reason),
        })
        .pipe(
          Effect.mapError((error) =>
            isThreadManagementError(error)
              ? threadManagementFailure(error)
              : failure(
                  "orchestration_error",
                  `Unable to interrupt thread ${input.threadId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                ),
          ),
        );
      if (result.type === "no_active_run") {
        return {
          threadId: input.threadId,
          runId: null,
          status: "no_active_run",
        } satisfies OrchestratorMcpThreadInterruptResult;
      }
      return {
        threadId: input.threadId,
        runId: result.run.id,
        status: result.type === "already_terminal" ? result.run.status : "interrupt_requested",
      } satisfies OrchestratorMcpThreadInterruptResult;
    }),
    forceStopThread: Effect.fn("OrchestratorMcpService.forceStopThread")(function* (scope, input) {
      if (scope.thread !== undefined) {
        return yield* failure("capability_denied", "Force stop requires an external MCP client.");
      }
      const { limits, target } = yield* loadScopedThread(scope, input.threadId, []);
      yield* assertTargetWithinLimits(limits, target.thread, scope.client);
      const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
      return yield* threadManagement
        .forceStopThread({ threadId: input.threadId, runId: input.runId })
        .pipe(
          Effect.provideService(DispatchModeLimit, { ...limits, refused }),
          Effect.catch((error) =>
            Effect.gen(function* () {
              const refusal = yield* Ref.get(refused);
              if (refusal !== undefined) {
                yield* assertTargetWithinLimits(
                  limits,
                  { ...refusal, id: refusal.threadId },
                  scope.client,
                );
              }
              return yield* failure(
                error.reason === "superseded" ? "thread_not_interruptible" : "orchestration_error",
                error.message,
              );
            }),
          ),
        );
    }),
  });
});

export const layer: Layer.Layer<
  OrchestratorMcpService,
  never,
  | SecureRandom.SecureRandom
  | ThreadManagementService.ThreadManagementService
  | ThreadLaunchService.ThreadLaunchService
  | GitVcsDriver.GitVcsDriver
  | ProviderRegistry.ProviderRegistry
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ScheduledTaskService.ScheduledTaskService
  | PipelineService.PipelineService
  | ProjectService.ProjectService
  | SecretRequests.SecretRequests
  | ServerSettings.ServerSettingsService
  | RemoteDelegation.RemoteDelegation
> = Layer.effect(OrchestratorMcpService, make);
