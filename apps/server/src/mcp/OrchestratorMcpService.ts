import { threadWork } from "@t3tools/contracts/orchestrationV2";
// @effect-diagnostics nodeBuiltinImport:off -- a short synchronous digest of a prompt; Effect Crypto is async and the summary is built synchronously.
import {
  CommandId,
  type EnvironmentId,
  MessageId,
  NodeId,
  type ProjectId,
  type RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { AutoRoutingConstraints, ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  idleCompactionOf,
  isOrchestrationV2TerminalRunStatus,
  isOrchestrationV2WorkActive,
  latestProviderTurnForAttempt,
  orchestrationV2RunAwaitsMemory,
  type OrchestrationV2ReviewAssignment,
  type OrchestrationV2ReviewSubject,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  mcpAutoRouteEvidence,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  type OrchestratorMcpAskUserInput,
  type OrchestratorMcpAskUserResult,
  type OrchestratorMcpCapabilitiesInput,
  type OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpClaimScheduledTaskOccurrenceInput,
  type OrchestratorMcpClaimScheduledTaskOccurrenceResult,
  type OrchestratorMcpCreatedThread,
  type OrchestratorMcpCreateThreadsInput,
  type OrchestratorMcpCreateThreadsResult,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpDeleteScheduledTaskInput,
  type OrchestratorMcpDeleteScheduledTaskResult,
  OrchestratorMcpFailure,
  type OrchestratorMcpLastRedemption,
  type OrchestratorMcpListScheduledTasksInput,
  type OrchestratorMcpListScheduledTasksResult,
  type OrchestratorMcpModelOption,
  type OrchestratorMcpModelTarget,
  type OrchestratorMcpReportScheduledRunInput,
  type OrchestratorMcpRequestSecretInput,
  type OrchestratorMcpRequestSecretResult,
  type OrchestratorMcpReviewAssignmentInput,
  type OrchestratorMcpReviewAssignmentResult,
  type OrchestratorMcpScheduledTask,
  type OrchestratorMcpScheduleTaskInput,
  type OrchestratorMcpScheduleTaskResult,
  type OrchestratorMcpSharedScheduledTasksInput,
  type OrchestratorMcpSharedScheduledTasksResult,
  type OrchestratorMcpTaskCancelInput,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpTaskRole,
  type OrchestratorMcpThreadDetail,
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
  type OrchestratorMcpUpdateScheduledTaskInput,
} from "@t3tools/contracts/orchestratorMcp";
import {
  isReasoningEffortOption,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
} from "@t3tools/contracts/model";
import { explicitWorkflowTarget, workflowParticipant } from "@t3tools/contracts/providerWorkflow";
import { isProviderAvailable, type ServerProviderModel } from "@t3tools/contracts/provider";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type ProviderInteractionMode,
  ProviderRequestKind,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import type {
  ProviderCreditGrant,
  ProviderCreditUse,
} from "@t3tools/contracts/providerUsageLimits";
import {
  DEFAULT_SCHEDULED_TASK_MAX_LIVE_RUNS,
  MAX_SCHEDULED_TASK_CHANGED_BY_CLIENT_LENGTH,
  SCHEDULED_TASK_CLAIM_PROTOCOL,
  type ScheduledTask,
  type ScheduledTaskProjectMachineOrder,
  type ScheduledTaskRecentRunCounts,
  scheduledTaskMachineOrderWitness,
  scheduledTaskSharedProjectKey,
  scheduledTaskThreadMode,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts/scheduledTask";
import { SECRET_REQUEST_UNSAVED_NOTE } from "@t3tools/contracts/secretRequest";
import {
  type RepoCapBypass,
  delegatedRoleTag,
  isNonImplementationDelegatedRole,
  passiveIntentOf,
} from "@t3tools/contracts/repoCap";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  isProviderInstanceBackgroundAllowed,
  resolveProjectProviderInstanceEnabled,
  type ServerSettings as ServerSettingsValue,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { isPayPerUseAccount } from "@t3tools/shared/usageLimits";
import { staleUsageObservations } from "@t3tools/provider-core/server/usageLimits";
import * as NodeCrypto from "node:crypto";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { providerConstraints } from "../provider/providerConstraints.ts";
import {
  acceptedOptionSelections,
  getProviderOptionCurrentValue,
  modelSelectionsEqual,
  resolveSelectableModel,
  pinnedModelSelection,
} from "@t3tools/shared/model";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveScheduledTaskDefaultModelSelection } from "@t3tools/shared/projectSettings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  autoModePick,
  canAccountRun,
  orderProviderInstancesForFailover,
} from "@t3tools/shared/serverSettings";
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
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import { isCodexWorkspaceRoutingFailure } from "../provider/CodexWorkspaceRouting.ts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AccountRouting from "../orchestration-v2/AccountRouting.ts";
import {
  acceptedLinkedSeat,
  describeAutoRouteExclusions,
  linkedQuotaProof,
} from "../orchestration-v2/AutoQuotaRouting.ts";
import { runningTaskForScopeKey } from "../orchestration-v2/DelegatedWorkKey.ts";
import * as ApiCreditUsage from "../provider/ApiCreditUsage.ts";
import * as UsageResetRedeemer from "../usage/UsageResetRedeemer.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as RepoCapTuner from "../peer/RepoCapTuner.ts";
import * as RepoConcurrencyAdmission from "../peer/RepoConcurrencyAdmission.ts";
import * as RepoWorktreeCapacity from "../peer/RepoWorktreeCapacity.ts";
import { isUserRequestedLaunch, withRepoSlotOrUserRequest } from "../peer/RepoCapUserRequest.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
  subagentStopNotice,
  delegatedTaskProgress,
  delegatedTaskReportRuns,
} from "@t3tools/provider-core/server/subagentProjection";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import {
  canRefreshDelegatedTaskObservation,
  terminalTaskResultFingerprint,
} from "../orchestration-v2/Orchestrator.ts";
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
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as WorkflowRefusal from "../orchestration-v2/workflowRefusal.ts";
import { placeholderThreadTitle } from "../orchestration-v2/placeholderThreadTitle.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isLiveThreadCheckout, reviewCheckoutProblem } from "../vcs/projectWorktree.ts";
import { outputRequestProblem } from "../orchestration-v2/runOutput.ts";
import {
  instructionDigest,
  openingTurnOf,
  reviewVerdictSchema,
} from "../orchestration-v2/reviewRecord.ts";
import { makeKeyedGate } from "../keyedGate.ts";
import { defaultWorktreeStrategy } from "../vcs/defaultWorktreeStrategy.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { occurrenceSlot } from "../scheduledTasks/Schedule.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  clientModeCeiling,
  demandWithoutCaller,
  type McpInvocationScope,
  type McpThreadInvocationScope,
  requireThreadScope,
  threadLinkFor,
} from "./McpInvocationContext.ts";
import * as Metrics from "../observability/Metrics.ts";
import {
  advertisedSlug,
  delegatedTaskRolePreference,
  findAdvertisedModel,
  interactionModeRank,
  overrideOptions,
  requireOfferedOptions,
  refuseAgentModePick,
  resolveInteractionMode,
  resolveRuntimeMode,
  reviewDeltaNote,
  isSameReviewTarget,
  isSameTaskPrompt,
  reviewRecordNote,
  reviewRequest,
  reviewRoundLimitFailure,
  reviewUnchangedFailure,
  reviewRoundText,
  runtimeModeRank,
  taskPrompt,
  withRoleEffort,
} from "./delegatedTaskModes.ts";
import {
  LAUNCH_REFUSAL_WAIT_MS,
  knownIncidentFor,
  launchRefusalFailure,
  parseLaunchRefusal,
} from "./delegatedLaunchRefusal.ts";
import { probeReviewedCheckout } from "./reviewProbe.ts";
import { decideReviewCarry, supersededReviews } from "./reviewCarryForward.ts";
import {
  captureCheckoutPushWatch,
  isStrictAncestor,
  PUSH_POLL_INTERVAL,
  pushedPast,
  type PushWatch,
  type SupersededHeadGit,
  supersededHeadReason,
} from "../git/supersededHead.ts";
import { assertTargetWithinLimits, isLiveCallerShell, threadNotFound } from "./threadAccess.ts";
import { providerUsageFields, publishesUsage, usageLimitReason } from "./orchestratorUsage.ts";

import { WITHHELD, withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as MachinePlacement from "../peer/MachinePlacement.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as CommandRunner from "../commandRunner/CommandRunner.ts";
import { clientRequestIdReusedMessage } from "./clientRequestReuse.ts";
import * as ReviewAssignmentRegistry from "./ReviewAssignmentRegistry.ts";
import {
  RESTRICTED_REVIEW_DRIVERS,
  RESTRICTED_REVIEW_RUNTIME_MODE,
} from "./ReviewAssignmentRegistry.ts";

// Return recoverable handles before common MCP client timeouts expire.
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const MAX_WAIT_TIMEOUT_MS = 45_000;
const DEFAULT_SECRET_REQUEST_TIMEOUT_MS = 10 * 60 * 1_000;
export const MAX_SECRET_REQUEST_TIMEOUT_MS = 60 * 60 * 1_000;
const TASK_WAKE_EVENTS = [
  { thread: "parent", eventType: "subagent.updated" },
  { thread: "child", eventType: "run.updated" },
  { thread: "child", eventType: "subagent.updated" },
  { thread: "child", eventType: "provider-thread.updated" },
  { thread: "child", eventType: "runtime-request.updated" },
] as const;
const SECRET_REQUEST_POLL_INTERVAL_MS = 500;
const MAX_LISTED_TASKS = 10;
const DEFAULT_THREAD_LIST_LIMIT = 10;
const DEFAULT_THREAD_READ_LIMIT = 10;
const DEFAULT_THREAD_RUN_LIMIT = 10;
const DEFAULT_THREAD_ITEM_MAX_CHARS = 500;
const THREAD_PULL_REQUEST_PREVIEW_LIMIT = 5;
// Claude Code saves MCP results over ~25k tokens to a file instead of showing them. Bytes, not
// chars: CJK text runs near one token per char, which a char budget lets through at 30k tokens.
const THREAD_READ_RESULT_MAX_BYTES = 30_000;
// Bounds re-checks when agents ask repeatedly; PATH lookups stay cached this long anyway.
const UNUSABLE_PROVIDER_RECHECK_AFTER_MS = 30_000;
/**
 * The longest provider re-checks hold a request. A linked machine's request comes through
 * T3 Connect, which drops one idle for about 100 s, and a provider's probe can outlast that,
 * so a request waits at most one forwarded wait piece and a slower check finishes on its own.
 */
const PROVIDER_RECHECK_WAIT = Duration.millis(PeerMcpClient.FORWARDED_WAIT_CHUNK_MS);
// Bounds the wait when capabilities refreshes stale usage for limit status without `usage: true`.
const CAPABILITIES_USAGE_LIMIT_REFRESH_WAIT_MS = 5_000;
const STILL_CHECKING = "A new check of this provider is still running; ask again for its result.";

/** An enabled instance its last check found unusable; a new check may find it installed or signed in. */
const isRecheckable = (provider: ServerProvider) =>
  provider.enabled &&
  isProviderAvailable(provider) &&
  providerConstraints(provider, true).length > 0;

interface ResolvedTarget {
  readonly modelSelection: ModelSelection;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
}

type TaskResultRead = "implicit" | "task-status" | "full-thread-read";
type TaskResultReader = Pick<OrchestrationV2Run, "id" | "activeAttemptId">;

// A provider reuses its thread credential across runs. Bind reads to the run at admission.
function taskResultReader(
  scope: McpThreadInvocationScope["thread"],
  parent: Pick<OrchestrationV2ThreadProjection, "runs">,
): OrchestrationV2Run | undefined {
  const active = ThreadManagementService.latestActiveRun(parent);
  return active?.providerInstanceId === scope.providerInstanceId &&
    active.threadId === scope.threadId
    ? active
    : undefined;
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
  /** Registers files a restricted reviewer may read, under a new handle, or revokes one. */
  readonly reviewAssignment: (
    scope: McpInvocationScope,
    input: OrchestratorMcpReviewAssignmentInput,
  ) => Effect.Effect<OrchestratorMcpReviewAssignmentResult, OrchestratorMcpFailure>;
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
  readonly sharedScheduledTasks: (
    scope: McpInvocationScope,
    input: OrchestratorMcpSharedScheduledTasksInput,
  ) => Effect.Effect<OrchestratorMcpSharedScheduledTasksResult, OrchestratorMcpFailure>;
  readonly claimScheduledTaskOccurrence: (
    scope: McpInvocationScope,
    input: OrchestratorMcpClaimScheduledTaskOccurrenceInput,
  ) => Effect.Effect<OrchestratorMcpClaimScheduledTaskOccurrenceResult, OrchestratorMcpFailure>;
  readonly reportScheduledRun: (
    scope: McpInvocationScope,
    input: Omit<OrchestratorMcpReportScheduledRunInput, "outcome"> & {
      readonly outcome: OrchestratorMcpReportScheduledRunInput["outcome"] | "no_work";
    },
  ) => Effect.Effect<ScheduledTaskId, OrchestratorMcpFailure>;
  readonly updateScheduledTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpUpdateScheduledTaskInput,
  ) => Effect.Effect<OrchestratorMcpScheduleTaskResult, OrchestratorMcpFailure>;
  readonly deleteScheduledTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDeleteScheduledTaskInput,
  ) => Effect.Effect<OrchestratorMcpDeleteScheduledTaskResult, OrchestratorMcpFailure>;
  /** Only status reaches the agent, never this value. */
  readonly requestSecret: (
    scope: McpInvocationScope,
    input: OrchestratorMcpRequestSecretInput,
  ) => Effect.Effect<OrchestratorMcpRequestSecretResult, OrchestratorMcpFailure>;
  /** Records the question and returns; the user's answer starts the caller's next turn. */
  readonly askUser: (
    scope: McpInvocationScope,
    input: OrchestratorMcpAskUserInput,
  ) => Effect.Effect<OrchestratorMcpAskUserResult, OrchestratorMcpFailure>;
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
    case "ThreadManagementRunNotResumedError":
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

// An agent's stop says so, with or without its own reason.
function agentStopReason(reason: string | undefined): string {
  return reason === undefined ? "Stopped by an agent" : `Stopped by an agent: ${reason}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const ONE_MACHINE_NEEDS_SHARED = "oneMachine needs a shared task: pass shared: true as well.";
const EXCLUDED_MACHINES_NEED_SHARED =
  "excludedMachines needs a shared task: pass shared: true as well.";
const MACHINE_ORDER_NEEDS_ONE_MACHINE =
  "machineOrder and machineWitness set up the machines of one-machine tasks: pass shared: true and oneMachine: true as well.";
const PROMPT_AND_PROMPT_FILE =
  "Pass `prompt` or `promptFile`, not both: a task with a prompt file runs what the file says.";
const CATCH_UP_NEEDS_FIXED_TIME =
  "catchUpMissedRun applies only to a fixed_time schedule: other schedules never catch up.";

/**
 * What a save sends as `shared`. A field the caller leaves out keeps the stored
 * value, so touching a shared task never re-adds an excluded machine.
 */
function sharedChoice(
  input: {
    readonly oneMachine?: boolean | undefined;
    readonly excludedMachines?: ReadonlyArray<EnvironmentId> | undefined;
    readonly machineOrder?: ReadonlyArray<EnvironmentId> | undefined;
    readonly machineWitness?: EnvironmentId | null | undefined;
  },
  stored: ScheduledTask["shared"] | undefined,
): NonNullable<ScheduledTaskUpsertInput["shared"]> {
  const runOn =
    input.oneMachine === undefined
      ? stored?.runOn
      : input.oneMachine
        ? ("one" as const)
        : ("every" as const);
  return {
    excludedEnvironmentIds: input.excludedMachines
      ? [...new Set(input.excludedMachines)]
      : (stored?.excludedEnvironmentIds ?? []),
    ...(runOn === undefined ? {} : { runOn }),
    ...(input.machineOrder === undefined ? {} : { machineOrder: [...new Set(input.machineOrder)] }),
    ...(input.machineWitness === undefined ? {} : { witnessEnvironmentId: input.machineWitness }),
  };
}

const PROMPT_PREVIEW_CHARS = 80;

function promptPreview(prompt: string): string {
  const flat = prompt.replace(/\s+/g, " ").trim();
  return flat.length > PROMPT_PREVIEW_CHARS ? `${flat.slice(0, PROMPT_PREVIEW_CHARS - 1)}…` : flat;
}

/** The occurrence a scheduled time names, as peers match it against their own. */
function occurrenceOf(task: ScheduledTask, scheduledFor: string): string {
  return occurrenceSlot(task.schedule, DateTime.makeUnsafe(scheduledFor));
}

/** The MCP caller as the author of a task change: its thread, or the client's name outside one. */
function scheduledTaskChanger(
  scope: McpInvocationScope,
): ScheduledTaskService.ScheduledTaskChanger {
  if (scope.thread !== undefined) return { kind: "mcp", threadId: scope.thread.threadId };
  const client = scope.client?.label.trim().slice(0, MAX_SCHEDULED_TASK_CHANGED_BY_CLIENT_LENGTH);
  return { kind: "mcp", threadId: null, ...(client ? { client } : {}) };
}

function machineOrderSummary(
  machineOrders: ReadonlyArray<ScheduledTaskProjectMachineOrder>,
  projectKey: string | null,
) {
  const stored = machineOrders.find(
    (order) => scheduledTaskSharedProjectKey(order.project) === projectKey,
  );
  const witness = scheduledTaskMachineOrderWitness(stored);
  return {
    machineOrder: stored?.order ?? [],
    ...(witness === null ? {} : { machineWitness: witness }),
  };
}

function scheduledTaskSummary(
  task: ScheduledTask,
  mayRun: boolean,
  lastRun: OrchestratorMcpScheduledTask["lastRun"],
  /** Null for a task its live-run limit does not apply to, or when they could not be counted. */
  liveRuns: number | null,
  machineOrders: ReadonlyArray<ScheduledTaskProjectMachineOrder>,
  includePrompt: boolean,
): OrchestratorMcpScheduledTask {
  const projectKey =
    task.shared == null ? null : scheduledTaskSharedProjectKey(task.shared.project);
  return {
    modelSelection: task.modelSelection,
    followsDefaultModel: task.followsDefaultModel ?? false,
    ...(task.fallbackModelSelections === undefined
      ? {}
      : { fallbackModelSelections: task.fallbackModelSelections }),
    scheduledTaskId: task.id,
    title: task.title,
    ...(task.description == null ? {} : { description: task.description }),
    ...(includePrompt ? { prompt: task.prompt } : {}),
    ...(task.promptFile == null ? {} : { promptFile: task.promptFile }),
    promptPreview: promptPreview(task.prompt),
    promptHash: NodeCrypto.createHash("sha256").update(task.prompt).digest("hex").slice(0, 12),
    enabled: task.enabled,
    projectId: task.projectId,
    boundThreadId: task.threadId,
    freshSession: scheduledTaskThreadMode(task) === "fresh_session",
    schedule: task.schedule,
    nextRunAt: task.nextRunAt,
    lastRunStatus: task.lastRunStatus,
    ...(task.webhook?.url == null || !mayRun || task.blockedByPolicy !== undefined
      ? {}
      : { webhookUrl: task.webhook.url }),
    ...(task.webhook === undefined
      ? {}
      : { webhookSignature: task.webhook.hasSecret ? "set" : "none" }),
    ...(task.blockedByPolicy === undefined ? {} : { blockedByPolicy: task.blockedByPolicy }),
    ...(task.placement === undefined ? {} : { placement: task.placement }),
    ...(task.group == null ? {} : { group: task.group }),
    shared: task.shared != null,
    ...(task.shared?.runOn === "one" ? { oneMachine: true } : {}),
    ...(task.shared == null || task.shared.excludedEnvironmentIds.length === 0
      ? {}
      : { excludedMachines: task.shared.excludedEnvironmentIds }),
    ...(task.shared?.runOn === "one" ? machineOrderSummary(machineOrders, projectKey) : {}),
    ...(task.shared == null
      ? {}
      : { definedOn: task.shared.revision.environmentId, definedAt: task.shared.revision.at }),
    ...(task.changedBy == null ? {} : { changedBy: task.changedBy }),
    ...(task.runCondition == null ? {} : { runCondition: task.runCondition }),
    ...(task.runCheckStartedAt == null ? {} : { checkingSince: task.runCheckStartedAt }),
    ...(task.runCheckScheduledFor == null
      ? {}
      : { checkingFor: occurrenceOf(task, task.runCheckScheduledFor) }),
    ...(task.lastNoWorkSkip == null
      ? {}
      : {
          lastSkipped: {
            ...task.lastNoWorkSkip,
            occurrence:
              task.lastNoWorkSkip.scheduledFor === null
                ? null
                : occurrenceOf(task, task.lastNoWorkSkip.scheduledFor),
          },
        }),
    ...(task.failingCheck == null ? {} : { failingCheck: task.failingCheck }),
    ...(task.schedule.type === "fixed_time" && task.catchUpMissedRun !== undefined
      ? { catchUpMissedRun: task.catchUpMissedRun }
      : {}),
    ...(task.delegateProviders === undefined || task.delegateProviders.length === 0
      ? {}
      : { delegateProviders: task.delegateProviders }),
    ...(task.capExemption === undefined ? {} : { capExemption: task.capExemption }),
    ...(task.routingConstraints == null ? {} : { routingConstraints: task.routingConstraints }),
    ...(liveRuns === null
      ? {}
      : { maxLiveRuns: task.maxLiveRuns ?? DEFAULT_SCHEDULED_TASK_MAX_LIVE_RUNS, liveRuns }),
    lastRun,
  };
}

const NO_RECENT_RUN_COUNTS: ScheduledTaskRecentRunCounts = {
  last7Days: { outcomes: {}, skipReasons: {} },
  last30Days: { outcomes: {}, skipReasons: {} },
};

const RUN_CONDITION_NEEDS_FULL_ACCESS =
  "A run condition runs a command without approval, so only a caller with full access can set one.";
const NULL_SCHEDULE_MODEL_SELECTION_MESSAGE =
  'Invalid argument "modelSelection": must be an object or omitted, not null. Omit "modelSelection" to keep the default or pass followsDefaultModel: true.';

/**
 * Large catalogs (OpenCode, Cursor, Pi) can list hundreds of models, so agents
 * get a short list by default and search for the rest. These providers have
 * small official catalogs, so all their current models are listed.
 */
const FULL_CATALOG_DRIVERS: ReadonlySet<string> = new Set([
  "codex",
  "claudeAgent",
  "antigravity",
  "muse",
  "grok",
  "fx",
]);
const LISTED_MODEL_LIMIT = 8;

/**
 * Lists visible models, keeping pinned models and limiting large catalogs by default.
 * Whole provider words select the provider; partial words filter models when any match.
 */
function listCapabilityModels(input: {
  readonly provider: ServerProvider;
  readonly preferences:
    | { readonly hiddenModels: ReadonlyArray<string>; readonly modelOrder: ReadonlyArray<string> }
    | undefined;
  readonly isPinned: (model: ServerProviderModel) => boolean;
  readonly searchTerms: ReadonlyArray<string>;
}) {
  const rank = new Map(input.preferences?.modelOrder.map((slug, index) => [slug, index]));
  const visible = input.provider.models
    .filter((model) => model.isCustom || !input.preferences?.hiddenModels.includes(model.slug))
    .toSorted((a, b) => (rank.get(a.slug) ?? rank.size) - (rank.get(b.slug) ?? rank.size));
  const { instanceId, driver, displayName } = input.provider;
  const providerText = `${instanceId} ${driver} ${displayName ?? ""}`.toLowerCase();
  // Whole ids like "codex-work" and their parts both name the provider.
  const providerWords = new Set([
    ...providerText.split(/\s+/),
    ...providerText.split(/[^\p{L}\p{N}]+/u),
  ]);
  const modelText = (model: ServerProviderModel) =>
    `${model.slug} ${model.name} ${model.subProvider ?? ""}`.toLowerCase();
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

/** Option ids, allowed values and role are all a delegating agent needs; labels are UI copy. */
function capabilityModelOption(descriptor: ProviderOptionDescriptor): OrchestratorMcpModelOption {
  const defaultValue = getProviderOptionCurrentValue(descriptor);
  const role = isReasoningEffortOption(descriptor) ? "reasoning" : descriptor.role;
  return {
    id: descriptor.id,
    values:
      descriptor.type === "boolean" ? [false, true] : descriptor.options.map((choice) => choice.id),
    ...(defaultValue === undefined ? {} : { default: defaultValue }),
    ...(role === undefined ? {} : { role }),
  };
}

/** Antigravity 1.3 IDs append the thinking level (`gemini-3.8-flash-high`); the agent still accepts them. */
function antigravitySuffixedModel(provider: ServerProvider, model: string) {
  if (provider.driver !== "antigravity" || findAdvertisedModel(provider, model)) return;
  const separator = model.lastIndexOf("-");
  if (separator === -1) return;
  const family = model.slice(0, separator);
  const value = model.slice(separator + 1);
  const thinking = provider.models
    .find((candidate) => candidate.slug === family)
    ?.capabilities?.optionDescriptors?.find(isReasoningEffortOption);
  if (thinking?.options.some((choice) => choice.id === value)) {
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

/** A provider that lists no models accepts any slug. */
const requireAdvertisedModel = (provider: ServerProvider, model: string) => {
  if (provider.models.length === 0 || findAdvertisedModel(provider, model) !== undefined) {
    return Effect.succeed(findAdvertisedModel(provider, model));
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

/**
 * Refuses a new thread before anything is created when its first turn would run on an account a
 * usage limit stopped. Without account routing (as in tests) nothing is refused.
 */
export const requireAccountWithRoom = Effect.fn("OrchestratorMcpService.requireAccountWithRoom")(
  function* (
    input: {
      readonly selection: ModelSelection;
      readonly projectId: ProjectId;
      readonly allowFailover?: boolean;
      readonly background?: boolean;
      /** The thread a delegate is for, whose allowance of prepaid credits then applies. */
      readonly requesterThreadId?: ThreadId;
      readonly routingConstraints?: AutoRoutingConstraints | undefined;
      readonly runtimeMode?: RuntimeMode;
      readonly cwd?: string;
      /**
       * The thread being launched. Its first message routes as itself, so it is the requester
       * Auto previews, and a linked Auto profile's proof names it.
       */
      readonly threadId?: ThreadId;
    },
    routing: Option.Option<AccountRouting.AccountRouting["Service"]>,
    // A launch commits its thread before the first message routes, so check the route first.
    previewQuotaRoute?: ThreadManagementService.ThreadManagementServiceShape["previewQuotaRoute"],
  ) {
    if (input.selection.quotaAwareAuto) {
      if (previewQuotaRoute === undefined) return;
      const { runtimeMode, selection } = input;
      const binding = selection.quotaBinding;
      // A launched thread is not its launcher's subagent, so the launcher's allowance stays behind.
      const requesterThreadId = input.threadId ?? input.requesterThreadId;
      const route = yield* previewQuotaRoute({
        projectId: input.projectId,
        workClass: "delegated",
        ...(input.background ? { background: true } : {}),
        ...(requesterThreadId === undefined ? {} : { requesterThreadId }),
        ...(input.routingConstraints === undefined
          ? {}
          : { routingConstraints: input.routingConstraints }),
        ...(input.selection.options === undefined
          ? {}
          : { requiredOptions: input.selection.options }),
        ...(runtimeMode === undefined ? {} : { runtimeMode }),
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        ...(binding
          ? {
              linkedSeat: acceptedLinkedSeat(binding, selection),
              ...(binding.role ? { role: binding.role } : {}),
            }
          : {}),
        accepts: (provider, profile) =>
          (!binding ||
            (provider.driver === binding.driver && modelSelectionsEqual(selection, profile))) &&
          (runtimeMode === undefined ||
            !provider.supportedRuntimeModes?.length ||
            provider.supportedRuntimeModes.includes(runtimeMode)),
      }).pipe(
        Effect.mapError(() =>
          failure(
            "auto_mode_unavailable",
            "Auto could not verify the destination state. Try again.",
          ),
        ),
      );
      if (route.kind === "ready") {
        // As ThreadManagementService checks the accepted profile when the first message routes.
        if (
          !binding ||
          (input.threadId !== undefined &&
            route.entitlement !== null &&
            route.driver === binding.driver &&
            modelSelectionsEqual(selection, route.selection) &&
            linkedQuotaProof(input.projectId, input.threadId, route) === binding.proof)
        )
          return;
        return yield* failure(
          "auto_mode_unavailable",
          "The accepted linked Auto profile no longer has the same verified allowance. The thread was not created.",
        );
      }
      return yield* failure(
        "auto_mode_unavailable",
        (route.kind === "unknown"
          ? "Auto has no eligible provider for this launch, and the next available time is unknown. The thread was not created."
          : route.kind === "usage_limited"
            ? "Auto has no eligible route now; every eligible provider is currently usage-limited and the next available time is unknown. The thread was not created."
            : `Auto has no eligible route now; the earliest ${route.kind} recovery is ${DateTime.formatIso(DateTime.makeUnsafe(route.atMs))}. The thread was not created.`) +
          describeAutoRouteExclusions(route.exclusions),
      );
    }
    if (Option.isNone(routing)) return;
    const limit = yield* routing.value.launchLimit(input);
    if (limit === null) return;
    const until =
      limit.limitedUntil === null
        ? " until an account reports available usage again"
        : ` until ${limit.limitedUntil}`;
    const reason =
      limit.credits === undefined || limit.credits === "spending" || limit.credits === "standby"
        ? ""
        : ` (${usageLimitReason(limit.credits)})`;
    return yield* failure(
      "provider_unavailable",
      `Account ${limit.instanceId} is usage-limited${until}${reason}, so the thread was not created. Pick an account without usageLimited or limitedUntil in orchestrator_capabilities, or retry when usage is available.`,
    );
  },
);

/** The receiving machine's seats or memory turned the start away. */
const isAdmissionRefusal = (error: OrchestratorMcpFailure) =>
  error.code === "repo_capacity_full" || error.code === "memory_short";

/**
 * Refuses another machine's delegated child before anything is created while this machine's
 * memory reads short, so the asking machine can place it elsewhere. A delegation made here waits
 * in the memory admission queue instead, and a chat the user starts is never held back.
 */
export const requireMemoryForDelegation = Effect.fn(
  "OrchestratorMcpService.requireMemoryForDelegation",
)(function* (admission: MemoryAdmission.MemoryAdmission["Service"]) {
  const shortage = yield* admission.shortage;
  if (shortage === null) return;
  return yield* failure(
    "memory_short",
    `Memory is short on the machine that would run the task: ${MemoryAdmission.describeMemoryShortage(shortage)}. The task was not started; delegate it to another machine, or retry once memory frees up there.`,
  );
});

const MEMORY_QUEUED_REASON =
  "Memory is short on this machine, so the task waits its turn and starts by itself once memory frees up.";

/** The selection as its model runs it, with its options checked as requireOfferedOptions does. */
const requireModelSelection = Effect.fn("OrchestratorMcpService.requireModelSelection")(function* (
  provider: ServerProvider,
  selection: ModelSelection,
  inheritedIds?: ReadonlySet<string>,
  requireOptionCatalog = false,
) {
  const model = yield* requireAdvertisedModel(provider, selection.model);
  const descriptors = model?.capabilities?.optionDescriptors;
  const options = yield* requireOfferedOptions(
    selection,
    descriptors ?? (requireOptionCatalog ? [] : undefined),
    inheritedIds,
  );
  const { options: _named, ...rest } = selection;
  return options === undefined ? rest : { ...rest, options };
});

/**
 * requireModelSelection where the selection's provider is registered here. One this environment
 * does not have, such as a fallback for another machine, is that machine's to check.
 */
export const requireRegisteredModelSelection = Effect.fn(
  "OrchestratorMcpService.requireRegisteredModelSelection",
)(function* (
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
  inheritedIds?: ReadonlySet<string>,
  requireOptionCatalog = false,
) {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  if (provider !== undefined) {
    return yield* requireModelSelection(provider, selection, inheritedIds, requireOptionCatalog);
  }
  if (requireOptionCatalog) {
    return yield* failure(
      "provider_unavailable",
      `Provider instance ${selection.instanceId} is not registered.`,
    );
  }
  return selection;
});

export const resolveLinkedDelegatedTaskModel = Effect.fn(
  "OrchestratorMcpService.resolveLinkedDelegatedTaskModel",
)(function* (input: {
  readonly role: OrchestratorMcpTaskRole;
  readonly explicitOptions?: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly auto?: false | undefined;
  readonly settings: ServerSettingsValue;
  readonly projectId: ProjectId;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly adapterIds: ReadonlyArray<ProviderInstanceId>;
}) {
  const { role, explicitOptions, auto, settings, projectId, providers, adapterIds } = input;
  const configured = settings.delegatedTaskModelSelections[role];
  if (configured === undefined) return undefined;
  if (configured.quotaAwareAuto === true && auto === false) return undefined;
  const selection = configured;
  // Its instance only carries the model; the quota router picks the account, as delegate_task does.
  if (selection.quotaAwareAuto === true) {
    return explicitOptions === undefined
      ? selection
      : {
          ...selection,
          options:
            (yield* requireOfferedOptions({ ...selection, options: explicitOptions }, undefined)) ??
            [],
        };
  }
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  if (
    provider === undefined ||
    providerConstraints(provider, adapterIds.includes(provider.instanceId)).length > 0 ||
    !resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId)
  ) {
    return undefined;
  }
  const model = findAdvertisedModel(provider, selection.model);
  if (model === undefined && provider.models.length > 0) return undefined;
  const descriptors = model?.capabilities?.optionDescriptors;
  const given =
    explicitOptions === undefined
      ? undefined
      : yield* requireOfferedOptions({ ...selection, options: explicitOptions }, descriptors ?? []);
  const options = overrideOptions(acceptedOptionSelections(descriptors, selection.options), given);
  const { options: _settingsOptions, ...base } = selection;
  const modelSelection: ModelSelection = options === undefined ? base : { ...base, options };
  return auto === false || explicitOptions !== undefined
    ? pinnedModelSelection(modelSelection)
    : modelSelection;
});

const requireVerifiedModelSelection = Effect.fn(
  "OrchestratorMcpService.requireVerifiedModelSelection",
)(function* (providers: ReadonlyArray<ServerProvider>, selection: ModelSelection) {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  if (provider === undefined || provider.models.length === 0)
    return yield* failure(
      "model_unavailable",
      `Model ${selection.model} is not advertised by provider ${selection.instanceId}.`,
    );
  yield* requireModelSelection(provider, selection);
});

export const requireModelPreferences = Effect.fn("OrchestratorMcpService.requireModelPreferences")(
  function* (providers: ReadonlyArray<ServerProvider>, patch: ServerSettingsPatch) {
    for (const selection of [
      patch.defaultModelSelection,
      patch.scheduledTaskModelSelection,
      ...Object.values(patch.delegatedTaskModelSelections ?? {}),
    ]) {
      if (selection == null) continue;
      yield* requireVerifiedModelSelection(providers, selection);
    }
  },
);

function taskStatusForRun(
  run:
    | Pick<OrchestrationV2Run, "status" | "restartCancelledBackgroundWork" | "memoryAdmission">
    | undefined,
): OrchestratorMcpDelegateTaskResult["status"] {
  if (run !== undefined && orchestrationV2RunAwaitsMemory(run)) return "queued";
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
      !isOrchestrationV2TerminalRunStatus(run.status) &&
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

/**
 * The child's session has opened, its launch already ended, or it waits for a reason that outlasts
 * the refusal wait: nothing more to learn about a refusal.
 */
function launchSettled(result: OrchestratorMcpDelegateTaskResult): boolean {
  return (
    endsTaskWait(result) ||
    result.queuedReason !== undefined ||
    (result.status !== "queued" && result.status !== "starting")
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

function pendingTaskApproval(
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "nodes" | "runtimeRequests">,
  taskId: NodeId,
  originalRun: OrchestrationV2Run | undefined,
) {
  const taskRunIds = new Set(
    child.runs
      .filter(
        (run) =>
          !isOrchestrationV2TerminalRunStatus(run.status) &&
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

export function pageIncludesTerminalTaskResult(input: {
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

  // The transfer names the item it delivered; a result worked out again now can name another.
  const delivered = transfer.sourcePoint.turnItemId;
  const result =
    delivered === undefined
      ? subagentResultForRun(input.target, run)
      : { turnItemId: delivered, messageId: null };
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
  const monitorRunIds = new Set(
    projection.messages
      .filter((message) => message.notification?.source.kind === "monitor")
      .map((message) => message.runId),
  );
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
      !isOrchestrationV2TerminalRunStatus(run.status) ||
      (run.status !== "rolled_back" && run.startedAt !== null)
    )
      supersede(run.restartContinuationOfRunId);
  }
  return projection.runs
    .filter(
      (run) =>
        isOrchestrationV2TerminalRunStatus(run.status) &&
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
  const detail = input.title?.trim() || input.prompt?.trim();
  if (!detail) return placeholderThreadTitle(input.parentTitle, input.index);
  if (detail.length <= 80) return detail;
  let end = 77;
  const previous = detail.charCodeAt(end - 1);
  const next = detail.charCodeAt(end);
  if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return `${detail.slice(0, end)}...`;
}

function threadSettlement(
  thread: Pick<OrchestrationV2ThreadShell, "settledOverride" | "settledAt" | "settledReason">,
): Pick<OrchestratorMcpThreadDetail, "settled" | "settledAt" | "settledReason"> {
  const settled = thread.settledOverride === "settled";
  return {
    settled,
    settledAt: settled && thread.settledAt !== null ? DateTime.formatIso(thread.settledAt) : null,
    settledReason: settled ? (thread.settledReason ?? null) : null,
  };
}

function threadSnooze(
  thread: Parameters<typeof isSnoozed>[0],
  nowMs: number,
): Pick<OrchestratorMcpThreadDetail, "snoozed" | "snoozedUntil"> {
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
function threadStatus(
  activeStatus: OrchestratorMcpThreadListItem["status"] | null | undefined,
  settledStatus: OrchestratorMcpThreadListItem["status"],
  pendingBackgroundTasks: OrchestrationV2ThreadShell["pendingBackgroundTasks"],
) {
  if (activeStatus != null) return activeStatus;
  if (settledStatus === "failed") return settledStatus;
  return backgroundWorkHoldsCompletion(pendingBackgroundTasks ?? []) ? "waiting" : settledStatus;
}

const LIVE_LISTED_THREAD_STATUSES: ReadonlySet<OrchestratorMcpThreadListItem["status"]> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

function listedThreadStatus(shell: OrchestrationV2ThreadShell) {
  return threadStatus(shell.activityRunStatus, shell.status, shell.pendingBackgroundTasks);
}

function listItemFromShell(
  scope: McpInvocationScope,
  shell: OrchestrationV2ThreadShell,
  nowMs: number,
  shape: { readonly full: boolean; readonly withProject: boolean },
): OrchestratorMcpThreadListItem {
  const compact = {
    threadId: shell.id,
    title: shell.title,
    link: threadLinkFor(scope, shell.id, shell.title),
    status: listedThreadStatus(shell),
    model: shell.modelSelection.model,
    updatedAt: DateTime.formatIso(shell.updatedAt),
    parentThreadId: shell.lineage.parentThreadId,
    ...threadWork(shell),
    ...(shell.launchedFrom ? { launchedFrom: shell.launchedFrom } : {}),
    ...(shell.folder ? { folder: shell.folder } : {}),
    ...(shell.queueHeld === true ? { queueHeld: true } : {}),
    ...(shape.full || shape.withProject ? { projectId: shell.projectId } : {}),
  } satisfies OrchestratorMcpThreadListItem;
  if (!shape.full) return compact;
  return {
    ...compact,
    createdBy: shell.createdBy,
    creationSource: shell.creationSource,
    latestRunId: shell.latestRunId,
    providerInstanceId: shell.modelSelection.instanceId,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
    linkedPullRequest: shell.linkedPullRequest ?? null,
    ...threadPullRequests(shell.pullRequests),
    ...threadSettlement(shell),
    ...threadSnooze(shell, nowMs),
    pinned: shell.pinnedAt != null,
    ...threadBackgroundWork(shell),
    parentThreadId: shell.lineage.parentThreadId,
    relationshipToParent: shell.lineage.relationshipToParent,
    ...(shell.delegatedFrom == null ? {} : { delegatedFrom: shell.delegatedFrom }),
    itemCount: shell.visibleItemCount,
    createdAt: DateTime.formatIso(shell.createdAt),
  };
}

function threadDetail(
  scope: McpInvocationScope,
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "runtimeRequests">,
  runCount: number,
  itemCount: number,
  shell: OrchestrationV2ThreadShell,
  nowMs: number,
  firstPage: boolean,
): OrchestratorMcpThreadDetail {
  const latest = ThreadManagementService.latestRun(projection);
  const active = ThreadManagementService.latestActiveRun(projection);
  return {
    threadId: projection.thread.id,
    projectId: projection.thread.projectId,
    title: projection.thread.title,
    link: threadLinkFor(scope, projection.thread.id, projection.thread.title),
    createdBy: projection.thread.createdBy,
    creationSource: projection.thread.creationSource,
    status: threadStatus(active?.status, latest?.status ?? "idle", shell.pendingBackgroundTasks),
    latestRunId: latest?.id ?? null,
    activeRunId: active?.id ?? null,
    providerInstanceId: projection.thread.modelSelection.instanceId,
    model: projection.thread.modelSelection.model,
    runtimeMode: projection.thread.runtimeMode,
    interactionMode: projection.thread.interactionMode,
    linkedPullRequest: projection.thread.linkedPullRequest ?? null,
    ...threadPullRequests(projection.thread.pullRequests, firstPage),
    titleRegeneration:
      projection.thread.titleRegeneration === undefined ||
      projection.thread.titleRegeneration === null
        ? null
        : {
            requestId: projection.thread.titleRegeneration.requestId,
            startedAt: DateTime.formatIso(projection.thread.titleRegeneration.startedAt),
          },
    lastTitleRegeneration:
      projection.thread.lastTitleRegeneration == null
        ? null
        : {
            ...projection.thread.lastTitleRegeneration,
            completedAt: DateTime.formatIso(projection.thread.lastTitleRegeneration.completedAt),
          },
    branch: projection.thread.branch,
    worktreePath: projection.thread.worktreePath,
    parentThreadId: projection.thread.lineage.parentThreadId,
    relationshipToParent: projection.thread.lineage.relationshipToParent,
    ...(projection.thread.delegatedFrom == null
      ? {}
      : { delegatedFrom: projection.thread.delegatedFrom }),
    ...threadWork(projection.thread),
    ...(projection.thread.launchedFrom ? { launchedFrom: projection.thread.launchedFrom } : {}),
    runCount,
    itemCount,
    pendingRequestCount: projection.runtimeRequests.filter(
      (request) => request.status === "pending",
    ).length,
    archived: projection.thread.archivedAt !== null,
    ...threadSettlement(projection.thread),
    ...threadSnooze(shell, nowMs),
    pinned: shell.pinnedAt != null,
    ...threadBackgroundWork(shell),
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
  return {
    ...mcpAutoRouteEvidence(run.autoRoute),
    runId: run.id,
    ordinal: run.ordinal,
    status: run.status,
    providerInstanceId: run.modelSelection.instanceId,
    model: run.modelSelection.model,
    executedModel: runExecutedModel(projection, run),
    requestedAt: DateTime.formatIso(run.requestedAt),
    startedAt: run.startedAt === null ? null : DateTime.formatIso(run.startedAt),
    completedAt: run.completedAt === null ? null : DateTime.formatIso(run.completedAt),
  };
}

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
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
    case "user_input_request":
      return jsonText(item.questions);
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
      return item.status === "failed" &&
        item.runId !== null &&
        isCodexWorkspaceRoutingFailure(item.failure)
        ? `${item.failure.message}\n\nResume the thread with continuationOfRunId: ${item.runId}`
        : item.failure.message;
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
    case "feedback_request":
      return `Asked the user to approve a ${item.preview.kind} report about ${item.preview.subject} for the T3 team: ${item.feedbackStatus}.`;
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

function timelineItem(input: {
  readonly row: OrchestrationV2ThreadProjection["visibleTurnItems"][number];
  readonly maxChars: number;
  readonly textOffset?: number;
  readonly messagesByThreadId: ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection["messages"]>;
}): OrchestratorMcpThreadTimelineItem {
  const itemText = turnItemText(input.row.item);
  const text = itemText === null ? null : withoutWebhookUrlToken(itemText);
  const offset = input.textOffset ?? 0;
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
    nextTextOffset: textTruncated ? end : null,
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
  const random = yield* SecureRandom.SecureRandom;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  // Optional so test runtimes without provider state refuse no launch on a usage limit.
  const accountRouting = yield* Effect.serviceOption(AccountRouting.AccountRouting);
  const apiCreditUsage = yield* Effect.serviceOption(ApiCreditUsage.ApiCreditUsage);
  const usageResetRedeemer = yield* Effect.serviceOption(UsageResetRedeemer.UsageResetRedeemer);
  const memoryAdmission = yield* MemoryAdmission.MemoryAdmission;
  const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const peerLinks = yield* PeerLinks.PeerLinks;
  const projects = yield* ProjectService.ProjectService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const remoteDelegation = yield* RemoteDelegation.RemoteDelegation;
  const commandRunner = yield* CommandRunner.CommandRunner;
  // Optional so runtimes without the trusted read broker refuse every assignment-isolated review.
  const reviewAssignments = yield* Effect.serviceOption(
    ReviewAssignmentRegistry.ReviewAssignmentRegistry,
  );
  // Optional so existing test runtimes stay unchanged; production server.ts provides all three.
  const hostResources = yield* Effect.serviceOption(HostResources.HostResources);
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const peerForwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const repoConcurrencyAdmission = yield* Effect.serviceOption(
    RepoConcurrencyAdmission.RepoConcurrencyAdmission,
  );
  const repoCapTuner = yield* Effect.serviceOption(RepoCapTuner.RepoCapTuner);
  const worktreeCapacity = Option.getOrUndefined(
    yield* Effect.serviceOption(RepoWorktreeCapacity.RepoWorktreeCapacity),
  );
  const readRepositoryIdentity = Option.getOrUndefined(
    yield* Effect.serviceOption(ProjectEnrichmentService.ProjectEnrichmentService),
  )?.readRepositoryIdentity;

  const readCapacity = () =>
    MachinePlacement.readLocalCapacity({
      hostResources,
      memoryAdmission,
      projections,
      projects,
      readRepositoryIdentity,
      repoCapTuner,
      worktreeCapacity,
    });

  /** Everything a restricted review needs that the request alone can show, checked before any reuse or forwarding. */
  const requireRestrictableReview = Effect.fn("OrchestratorMcpService.requireRestrictableReview")(
    function* (
      owner: ThreadId,
      input: OrchestratorMcpDelegateTaskInput,
      assignment: OrchestrationV2ReviewAssignment,
    ) {
      if (Option.isNone(reviewAssignments)) {
        return yield* failure(
          "restricted_review_unsupported",
          "Assignment isolation is unavailable in this environment.",
        );
      }
      // Only the thread that registered the assignment hands it to a reviewer.
      if (!(yield* reviewAssignments.value.isRegistered({ owner, handle: assignment.handle }))) {
        return yield* failure(
          "invalid_request",
          "This thread registered no review assignment with this handle here.",
        );
      }
      if (input.auto === true) {
        return yield* failure(
          "restricted_review_unsupported",
          "Assignment isolation binds one native account. Pass target instead of auto:true.",
        );
      }
      if (input.target?.environmentId !== undefined) {
        return yield* failure(
          "restricted_review_unsupported",
          "Assignment isolation runs only in this environment, where its read broker is registered.",
        );
      }
      if (input.runtimeMode !== undefined && input.runtimeMode !== RESTRICTED_REVIEW_RUNTIME_MODE) {
        return yield* failure(
          "restricted_review_unsupported",
          `An assignment-isolated review runs ${RESTRICTED_REVIEW_RUNTIME_MODE}; omit runtimeMode.`,
        );
      }
      if (input.interactionMode !== undefined && input.interactionMode !== "default") {
        return yield* failure(
          "restricted_review_unsupported",
          "An assignment-isolated review runs in the default interaction mode; omit interactionMode.",
        );
      }
    },
  );

  /**
   * A clientRequestId keeps the isolation it was accepted with, so a retry can neither return an
   * ordinary task as a restricted review nor turn one review into another assignment's.
   */
  const requireAcceptedIsolation = Effect.fn("OrchestratorMcpService.requireAcceptedIsolation")(
    function* (input: {
      readonly accepted: { readonly remote: true } | { readonly childThreadId: ThreadId | null };
      readonly requested: OrchestrationV2ReviewAssignment | undefined;
    }) {
      if ("remote" in input.accepted) {
        if (input.requested === undefined) return;
        return yield* failure(
          "restricted_review_unsupported",
          "This clientRequestId was accepted as a task in another environment, where assignment isolation does not run. Use a new clientRequestId.",
        );
      }
      const childThreadId = input.accepted.childThreadId;
      const accepted =
        childThreadId === null
          ? undefined
          : (yield* threadManagement
              .getThreadRecords(childThreadId, [])
              .pipe(Effect.mapError(threadManagementFailure))).thread.reviewAssignment;
      if (accepted?.handle === input.requested?.handle) return;
      return yield* failure(
        "invalid_request",
        "This clientRequestId was accepted with different isolation. Use a new clientRequestId for a different task.",
      );
    },
  );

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

  /**
   * How a run answered its thread's only instruction, when it did so in that one turn, which only
   * the machine it ran on can tell: a linked delegation that asked for output, such as a pinned
   * review's verdict, records that output only then, and only for the instruction it sent, which
   * the digest lets it check, since a queued run's message can be edited here.
   */
  const openingTurnHere = Effect.fn("OrchestratorMcpService.openingTurnHere")(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ) {
    const thread = yield* threadManagement
      .getThreadRecords(
        threadId,
        ["messages", "runs", "attempts", "runtimeRequests", "providerThreads", "providerTurns"],
        { messageRoles: ["user", "system"] },
      )
      .pipe(Effect.mapError(threadManagementFailure));
    const providerThread = thread.providerThreads.find(({ id }) => id === run.providerThreadId);
    if (providerThread === undefined) return undefined;
    const executedModel = latestProviderTurnForAttempt(
      thread.providerTurns,
      run.activeAttemptId,
    )?.model;
    const instruction = thread.messages.find(({ id }) => id === run.userMessageId);
    if (instruction === undefined) return undefined;
    const turn = openingTurnOf({
      thread,
      isInstruction: (message) => message === instruction,
      output: run.output,
      reviewer: {
        driver: providerThread.driver,
        providerInstanceId: run.providerInstanceId,
        model: run.modelSelection.model,
        ...(executedModel === undefined ? {} : { executedModel }),
      },
    });
    return turn === undefined
      ? undefined
      : { ...turn, instructionSha256: instructionDigest(instruction.text) };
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
    const { parent } = yield* loadCaller(scope, ["runs"]);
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
    const input = { projectId: shell.projectId, threadId };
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
      threadManagement.getRunCount(threadId),
    ]).pipe(Effect.mapError(threadManagementFailure));
    const { providerTurns } = yield* threadManagement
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

  const scanWorkspace = (instanceId: ServerProvider["instanceId"], cwd: string) =>
    projects
      .workspaceScanDirectory(cwd)
      .pipe(
        Effect.flatMap((scanCwd) =>
          providerRegistry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd }),
        ),
      );

  const loadOrchestrationCapableInstanceIds = () =>
    providerAdapters.list().pipe(Effect.map((instanceIds) => new Set(instanceIds)));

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
        background: true,
      })
      .pipe(Effect.mapError(threadManagementFailure));

  // The check running for each instance, which every request arriving meanwhile awaits.
  const checksInFlight = new Map<ProviderInstanceId, Deferred.Deferred<void>>();
  const checkedAtOf = (providers: ReadonlyArray<ServerProvider>, instanceId: ProviderInstanceId) =>
    providers.find((provider) => provider.instanceId === instanceId)?.checkedAt;

  /** When a request's provider re-checks stop holding it: one wait for all of them. */
  const recheckDeadline = Clock.currentTimeMillis.pipe(
    Effect.map((nowMs) => nowMs + Duration.toMillis(PROVIDER_RECHECK_WAIT)),
  );

  /**
   * The instance's running check, else a new one unless the registry checked it since `seen` was
   * read. It runs detached, so one that outlasts every caller's wait still updates the registry.
   * Claim and fork are one step, or an interrupted caller would leave a claim nothing completes.
   */
  const sharedCheck = (instanceId: ProviderInstanceId, seen: ReadonlyArray<ServerProvider>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        const running = checksInFlight.get(instanceId);
        if (running !== undefined) return Effect.succeed(running);
        const done = Deferred.makeUnsafe<void>();
        checksInFlight.set(instanceId, done);
        const check = loadProviders.pipe(
          Effect.flatMap((current) =>
            checkedAtOf(current, instanceId) === checkedAtOf(seen, instanceId)
              ? providerRegistry.refreshInstance(instanceId)
              : Effect.void,
          ),
          Effect.asVoid,
        );
        return restore(check).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => checksInFlight.delete(instanceId)).pipe(
              Effect.andThen(Deferred.done(done, exit)),
            ),
          ),
          Effect.forkDetach,
          Effect.as(done),
        );
      }),
    );

  /** Whether `check` ended by `deadline`. */
  const endedBy = (check: Deferred.Deferred<void>, deadline: number) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((nowMs) =>
        nowMs >= deadline
          ? Deferred.isDone(check)
          : Deferred.await(check).pipe(
              Effect.timeoutOption(Duration.millis(deadline - nowMs)),
              Effect.map(Option.isSome),
            ),
      ),
    );

  /**
   * Re-checks `instanceIds` until `deadline` at most; `checking` names those whose check still
   * runs then, which finishes on its own.
   */
  const recheckInstances = Effect.fn("OrchestratorMcpService.recheckInstances")(function* (
    instanceIds: ReadonlyArray<ProviderInstanceId>,
    seen: ReadonlyArray<ServerProvider>,
    deadline: number,
  ) {
    if (instanceIds.length === 0) {
      return { providers: seen, checking: new Set<ProviderInstanceId>() };
    }
    const outlasted = yield* Effect.forEach(
      instanceIds,
      (instanceId) =>
        sharedCheck(instanceId, seen).pipe(
          Effect.flatMap((check) => endedBy(check, deadline)),
          Effect.map((ended) => (ended ? [] : [instanceId])),
        ),
      { concurrency: "unbounded" },
    );
    return { providers: yield* loadProviders, checking: new Set(outlasted.flat()) };
  });

  const resolveTargetRechecking = (
    input: Parameters<typeof resolveTarget>[0] & { readonly cwd?: string | undefined },
    recheckBy: number,
  ) => {
    const requestedDriver =
      input.target?.providerInstanceId === undefined ? input.target?.driverKind : undefined;
    const instanceIds =
      requestedDriver === undefined
        ? [input.target?.providerInstanceId ?? input.parent.thread.modelSelection.instanceId]
        : input.providers
            .filter((provider) => provider.driver === requestedDriver && isRecheckable(provider))
            .map((provider) => provider.instanceId);
    return resolveTarget({
      ...input,
      providers: withWorkspaceModels(input.providers, input.cwd),
    }).pipe(
      Effect.catchIf(
        (error) => error.code === "provider_unavailable" || error.code === "model_unavailable",
        () =>
          recheckInstances(instanceIds, input.providers, recheckBy).pipe(
            Effect.flatMap(({ providers, checking }) =>
              (input.cwd === undefined
                ? Effect.succeed(providers)
                : Effect.forEach(
                    instanceIds,
                    (instanceId) => scanWorkspace(instanceId, input.cwd!),
                    { concurrency: "unbounded", discard: true },
                  ).pipe(Effect.andThen(loadProviders))
              ).pipe(
                Effect.flatMap((current) =>
                  resolveTarget({ ...input, providers: withWorkspaceModels(current, input.cwd) }),
                ),
                Effect.mapError((error) =>
                  error.code === "provider_unavailable" &&
                  instanceIds.some((instanceId) => checking.has(instanceId))
                    ? failure("provider_unavailable", `${error.message} ${STILL_CHECKING}`)
                    : error,
                ),
              ),
            ),
          ),
      ),
    );
  };

  /**
   * Re-checks providers last seen unusable, so a since-installed or signed-in one is reported
   * usable, and when `includeUsage` is given, those whose usage reading is stale.
   */
  const loadProvidersRechecked = Effect.fn("OrchestratorMcpService.loadProvidersRechecked")(
    function* (includeUsage?: (provider: ServerProvider) => boolean, usageWaitMs?: number) {
      const providers = yield* loadProviders;
      const nowMs = yield* Clock.currentTimeMillis;
      const recheckBy = yield* recheckDeadline;
      const readiness = recheckInstances(
        providers
          .filter(
            (provider) =>
              isRecheckable(provider) &&
              nowMs - Date.parse(provider.checkedAt) >= UNUSABLE_PROVIDER_RECHECK_AFTER_MS,
          )
          .map((provider) => provider.instanceId),
        providers,
        recheckBy,
      );
      if (!includeUsage) return yield* readiness;
      const staleObservations = (provider: ServerProvider) =>
        includeUsage(provider) && provider.usageLimits?.unavailable?.reason !== "unsupported"
          ? staleUsageObservations(provider, nowMs)
          : [];
      const instanceIds = providers
        .filter((provider) => staleObservations(provider).length > 0)
        .map((provider) => provider.instanceId);
      if (instanceIds.length === 0) return yield* readiness;
      const waitMs =
        usageWaitMs === undefined ? recheckBy - nowMs : Math.min(recheckBy - nowMs, usageWaitMs);
      const [health] = yield* Effect.all(
        [
          readiness,
          providerRegistry.refreshUsageIfStale({
            instanceIds,
            staleObservations,
            waitMs,
          }),
        ],
        { concurrency: 2 },
      );
      return { providers: yield* loadProviders, checking: health.checking };
    },
  );

  const readSettings = serverSettings.getSettings.pipe(
    Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
  );

  /** The model settings pick for a delegated task's role, used when the agent names none. */
  const delegatedTaskRoleSelection = Effect.fn("OrchestratorMcpService.delegatedTaskRoleSelection")(
    function* (input: {
      readonly role?: OrchestratorMcpTaskRole | undefined;
      readonly target?: OrchestratorMcpModelTarget | undefined;
    }) {
      const role = delegatedTaskRolePreference(input);
      if (role === undefined) return undefined;
      const settings = yield* readSettings;
      return settings.delegatedTaskModelSelections[role];
    },
  );

  const resolveTarget = Effect.fn("OrchestratorMcpService.resolveTarget")(function* (input: {
    readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
    readonly target: OrchestratorMcpModelTarget | undefined;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly heldSelection?: ModelSelection;
    readonly skipAgentModeRefusal?: boolean;
    readonly validateInheritedModel?: boolean;
    readonly requireOptionCatalog?: boolean;
    readonly role?: OrchestratorMcpTaskRole | undefined;
    readonly auto?: boolean | undefined;
  }): Effect.fn.Return<ResolvedTarget, OrchestratorMcpFailure> {
    const requestedInstanceId = input.target?.providerInstanceId;
    const requestedDriver = input.target?.driverKind;
    const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
    const settings = yield* readSettings;
    let instanceId = requestedInstanceId;
    let driverModel: string | undefined;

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
        (candidate) =>
          !isPayPerUseAccount(candidate) &&
          providerConstraints(candidate, true).length === 0 &&
          isProviderInstanceBackgroundAllowed(settings, candidate.instanceId),
      );
      const inheritedCandidate = healthyCandidates.find(
        (candidate) => candidate.instanceId === input.parent.thread.modelSelection.instanceId,
      );
      const orderedCandidates = [
        ...(inheritedCandidate === undefined ? [] : [inheritedCandidate]),
        ...healthyCandidates.filter((candidate) => candidate !== inheritedCandidate),
      ];
      for (const candidate of orderedCandidates) {
        const enabledForProject = yield* threadManagement.isProviderInstanceEnabledForProject({
          projectId: input.parent.thread.projectId,
          instanceId: candidate.instanceId,
        });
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
      const inherited = input.parent.thread.modelSelection;
      driverModel =
        input.target?.model ??
        (instanceId === inherited.instanceId
          ? inherited.model
          : candidates.find((provider) => provider.instanceId === instanceId)?.models[0]?.slug);
      if (driverModel !== undefined && Option.isSome(accountRouting)) {
        const parentCanRun =
          instanceId === inherited.instanceId &&
          inheritedCandidate !== undefined &&
          resolveSelectableModel(requestedDriver, driverModel, inheritedCandidate.models) !==
            null &&
          (yield* accountRouting.value.launchLimit({
            projectId: input.parent.thread.projectId,
            selection: { instanceId, model: driverModel },
            background: true,
            requesterThreadId: input.parent.thread.id,
          })) === null;
        const withRoom = yield* accountRouting.value.accountsWithRoom({
          driver: requestedDriver,
          projectId: input.parent.thread.projectId,
          model: driverModel,
          background: true,
          requesterThreadId: input.parent.thread.id,
        });
        // A parent account that would spend prepaid credits, or must sign in to an MCP server again
        // and so start the child without its tools, is left for an account that ranks above it:
        // plan usage before credits, which cost money, then no sign-in to redo.
        const rank = (candidate: (typeof withRoom)[number]) =>
          (candidate.onCredits ? 2 : 0) + (candidate.mcpSignInsNeeded.length > 0 ? 1 : 0);
        const parent = withRoom.find((candidate) => candidate.instanceId === inherited.instanceId);
        const parentRank = parent === undefined ? 0 : rank(parent);
        if (!parentCanRun || parentRank > 0) {
          for (const candidate of withRoom) {
            if (parentCanRun && rank(candidate) >= parentRank) continue;
            if (!healthyCandidates.some((provider) => provider.instanceId === candidate.instanceId))
              continue;
            if (
              !(yield* threadManagement.isProviderInstanceEnabledForProject({
                projectId: input.parent.thread.projectId,
                instanceId: candidate.instanceId,
              }))
            )
              continue;
            instanceId = candidate.instanceId;
            driverModel = candidate.model;
            break;
          }
        }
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
    const constraints = [
      ...providerConstraints(provider, orchestrationCapableInstanceIds.has(provider.instanceId)),
      ...(isProviderInstanceBackgroundAllowed(settings, provider.instanceId)
        ? []
        : ["Reserved for interactive chats only (background runs disabled)."]),
    ];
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
      driverModel ??
      requestedModel ??
      (instanceId === inheritedSelection.instanceId
        ? inheritedSelection.model
        : provider.models[0]?.slug);
    if (model === undefined) {
      return yield* failure(
        "model_unavailable",
        `Provider ${instanceId} has no model available for inheritance.`,
      );
    }
    // t3_thread_launch keeps a selection as given, so an inherited model can be an alias, and its
    // options values its model no longer offers.
    const slug =
      (requestedModel === undefined && input.validateInheritedModel !== true
        ? findAdvertisedModel(provider, model)
        : yield* requireAdvertisedModel(provider, model)
      )?.slug ?? model;

    const descriptors = provider.models.find((candidate) => candidate.slug === slug)?.capabilities
      ?.optionDescriptors;
    const requestedOptions =
      input.target?.options === undefined
        ? undefined
        : ((yield* requireOfferedOptions(
            { instanceId, model, options: input.target.options },
            descriptors ?? (input.requireOptionCatalog === true ? [] : undefined),
          )) ?? []);

    const namedOptions =
      antigravityTarget === undefined || requestedOptions?.length === 0
        ? requestedOptions
        : overrideOptions([antigravityTarget.thinking], requestedOptions);
    const heldSelection = input.heldSelection ?? input.parent.thread.modelSelection;
    if (input.skipAgentModeRefusal !== true) {
      yield* refuseAgentModePick({
        callerRuntimeMode: input.parent.thread.runtimeMode,
        picked: namedOptions,
        descriptors: descriptors ?? [],
        held: heldSelection.instanceId === instanceId ? heldSelection.options : undefined,
      });
    }

    // Either side may name the model by an alias, so both are compared as the account's slug.
    const inheritsOptions =
      instanceId === inheritedSelection.instanceId &&
      slug === advertisedSlug(provider, inheritedSelection.model);
    // A child whose target names nothing runs as its parent, or its role's model, does: Auto
    // stays Auto. Auto picks its own provider, account, model and options when a child starts,
    // so a target that names any of them runs exactly as named instead.
    const namesNothing =
      requestedInstanceId === undefined &&
      requestedDriver === undefined &&
      requestedModel === undefined &&
      input.target?.options === undefined;
    const inheritedOptions = inheritsOptions
      ? acceptedOptionSelections(descriptors, inheritedSelection.options)
      : undefined;
    const merged = overrideOptions(inheritedOptions, namedOptions);
    const heldOptions = acceptedOptionSelections(descriptors, heldSelection.options);
    // Options a role or Auto setting chose are kept; only the coordinator's own are replaced.
    const coordinatorOptions =
      !inheritsOptions ||
      modelSelectionsEqual(
        { instanceId, model: slug, ...(inheritedOptions ? { options: inheritedOptions } : {}) },
        {
          instanceId,
          model: slug,
          ...(heldOptions ? { options: heldOptions } : {}),
        },
      );
    const options =
      namedOptions === undefined &&
      coordinatorOptions &&
      !(namesNothing && inheritedSelection.quotaAwareAuto === true && input.auto !== false)
        ? withRoleEffort({ role: input.role, descriptors, options: merged })
        : merged;
    return {
      modelSelection: {
        instanceId,
        model,
        ...(options === undefined ? {} : { options }),
      },
      supportedRuntimeModes: provider.supportedRuntimeModes,
    };
  });

  const requestKey = (clientRequestId: string | undefined): Effect.Effect<string> =>
    clientRequestId === undefined ? random.uuidV4() : Effect.succeed(clientRequestId);

  const taskNotFound = Effect.fn("OrchestratorMcpService.taskNotFound")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
  ): Effect.fn.Return<never, OrchestratorMcpFailure> {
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

  const observeTaskResult = Effect.fn("OrchestratorMcpService.observeTaskResult")(function* (
    scope: McpThreadInvocationScope,
    task: OrchestrationV2Subagent,
    parent: Pick<OrchestrationV2ThreadProjection, "runs">,
    reader: TaskResultReader,
    source: TaskResultRead,
  ) {
    const resultFingerprint = terminalTaskResultFingerprint(task);
    if (resultFingerprint === null) return;
    const observingRun = taskResultReader(scope.thread, parent);
    if (observingRun?.id !== reader.id || observingRun.activeAttemptId !== reader.activeAttemptId)
      return;
    const logObservationError = (
      error: Effect.Error<ReturnType<typeof threadManagement.dispatch>>,
    ) =>
      Effect.logError("orchestrator-mcp.task-result-observation-failed", {
        threadId: scope.thread.threadId,
        taskId: task.id,
        source,
        error: error._tag,
        cause: error,
      });
    const state = task.completionDelivery?.state;
    if (state === "disposed" && source === "implicit") return;
    const refresh = state === "acknowledged" || state === "disposed";
    let runsForRefresh: ReadonlyArray<OrchestrationV2Run> = parent.runs;
    const previousObserverRunId = task.completionDelivery?.observedByRunId;
    if (
      refresh &&
      previousObserverRunId != null &&
      !parent.runs.some((run) => run.id === previousObserverRunId)
    ) {
      const previous = yield* loadThreadRecords(scope.thread.threadId, ["runs"], {
        runIds: [previousObserverRunId],
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (previous !== undefined) {
        runsForRefresh = [...parent.runs, ...previous.runs];
      }
    }
    if (refresh && !canRefreshDelegatedTaskObservation(task, runsForRefresh, observingRun)) {
      return;
    }
    const dispatch = threadManagement.dispatch({
      type: "delegated_task.completion-delivery.observe",
      commandId: stableCommandId({
        scope,
        requestKey: yield* requestKey(undefined),
        operation: `${source}-observe-result`,
      }),
      threadId: scope.thread.threadId,
      taskId: task.id,
      observedByRunId: reader.id,
      observedByAttemptId: reader.activeAttemptId,
      providerInstanceId: scope.thread.providerInstanceId,
      resultFingerprint,
      source: source === "implicit" ? "implicit" : "explicit",
    });
    if (refresh) {
      yield* dispatch.pipe(Effect.catch(logObservationError));
      return;
    }
    yield* dispatch.pipe(
      Effect.mapError((error) =>
        failure(
          "orchestration_error",
          `Unable to acknowledge delegated task ${task.id}: ${errorMessage(error)}`,
        ),
      ),
    );
  });

  const readTask = Effect.fn("OrchestratorMcpService.readTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    waitTimedOut = false,
    delivery?: "task-status" | TaskResultReader,
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    yield* requireCapability(scope);
    const source: TaskResultRead = delivery === "task-status" ? "task-status" : "implicit";
    const observeIfTerminal = Effect.fn("OrchestratorMcpService.observeIfTerminal")(function* (
      currentTask: OrchestrationV2Subagent,
      returned: Pick<OrchestratorMcpDelegateTaskResult, "status" | "summary">,
    ) {
      if (delivery === undefined || !isTerminalTaskStatus(returned.status)) return;
      // A row read before its child settled has no result yet, so it is read again. Only the
      // result and status this read returned are acknowledged: a newer run that settled in
      // between, even with the same text, would otherwise count as delivered unseen.
      const observedTask =
        terminalTaskResultFingerprint(currentTask) !== null
          ? currentTask
          : (yield* loadTasks(scope.thread.threadId, [currentTask.id])).find(
              (candidate) => candidate.id === currentTask.id,
            );
      if (
        observedTask === undefined ||
        terminalTaskResultFingerprint(observedTask) === null ||
        observedTask.result !== returned.summary ||
        observedTask.status !== returned.status
      )
        return;
      if (observedTask.completionDelivery?.state === "disposed" && source === "implicit") return;
      const parentProjection = yield* loadCallerRecords(scope.thread.threadId, ["runs"]);
      const reader =
        delivery === "task-status" ? taskResultReader(scope.thread, parentProjection) : delivery;
      if (reader === undefined) return;
      yield* observeTaskResult(scope, observedTask, parentProjection, reader, source);
    });
    const task = (yield* loadTasks(scope.thread.threadId, [taskId])).find(
      (candidate) =>
        candidate.id === taskId &&
        candidate.origin === "app_owned" &&
        candidate.threadId === scope.thread.threadId,
    );
    if (
      task === undefined ||
      (task.childThreadId === null && task.remoteChild === undefined && task.command === undefined)
    ) {
      return yield* taskNotFound(scope, taskId);
    }
    if (task.childThreadId === null) {
      const result = yield* readRecordedTask(scope, task, waitTimedOut);
      yield* observeIfTerminal(task, result);
      return result;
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
    const progress = delegatedTaskProgress(childControls);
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
    // Only the task's own result looks back for its report, and only among its own runs.
    const reportRuns =
      task.result === null && taskResultRun !== undefined
        ? delegatedTaskReportRuns(childControls, taskResultRun)
        : [];
    const resultRunIds = [
      ...new Set(
        [taskResultRun?.id, terminalRun?.id, ...reportRuns.map((run) => run.id)].filter(
          (id): id is RunId => id !== undefined,
        ),
      ),
    ];
    const resultRecords = yield* threadManagement
      .getThreadRecords(task.childThreadId, ["messages", "turnItems"], {
        messageRoles: ["assistant"],
        messageRunIds: resultRunIds,
        turnItemRunIds: resultRunIds,
        turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
      })
      .pipe(Effect.mapError(threadManagementFailure));
    const childProjection = {
      ...childControls,
      messages: [...childControls.messages, ...resultRecords.messages],
      turnItems: resultRecords.turnItems,
    };
    const resultText = (run: OrchestrationV2Run) =>
      subagentResultForRun(
        { ...childProjection, runs: run.id === taskResultRun?.id ? reportRuns : [] },
        run,
      ).text;
    const workState =
      task.result !== null ? "result_available" : heldForRestart ? "working" : taskWorkState;
    const statusRun = taskResultRun ?? childRun;
    const runStatus = taskStatusForRun(statusRun);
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
    const waitsForMemory =
      status === "queued" && statusRun !== undefined && orchestrationV2RunAwaitsMemory(statusRun);
    const derivedResult =
      task.result !== null
        ? task.result
        : taskResultRun !== undefined && isTerminalTaskStatus(status)
          ? resultText(taskResultRun)
          : null;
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
    const resultTransfer = taskResultTransfer(scope.thread.threadId, childProjection, task) ?? null;
    const terminalStatus = terminalRun === undefined ? null : taskStatusForRun(terminalRun);
    const latestTerminalSummary = canExposeTaskRunResult(terminalRun)
      ? terminalRun.id === childRun?.id
        ? derivedResult
        : resultText(terminalRun)
      : null;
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
    const reviewRound = reviewRoundText(task.review);
    const reviewEvidence =
      childControls.thread.reviewAssignment === undefined || Option.isNone(reviewAssignments)
        ? undefined
        : yield* reviewAssignments.value.evidence(task.childThreadId);
    const result = {
      ...mcpAutoRouteEvidence(childRun?.autoRoute),
      taskId: task.id,
      childThreadId: task.childThreadId,
      ...(reviewRound === undefined ? {} : { reviewRound }),
      ...(reviewEvidence === undefined ? {} : { reviewEvidence }),
      link: formatThreadLink(
        { environmentId: scope.environmentId, threadId: task.childThreadId },
        childControls.thread.title,
      ),
      childRunId: childRun?.id ?? null,
      childNodeId: task.id,
      status,
      ...(waitsForMemory ? { queuedReason: MEMORY_QUEUED_REASON } : {}),
      workState,
      hasPendingChildRuns: hasPendingChildRuns(childProjection, childRun),
      providerInstanceId: modelSelection.instanceId,
      model: modelSelection.model,
      executedModel: runExecutedModel(childControls, executionRun),
      options: modelSelection.options ?? [],
      ...(task.degradedReason === undefined ? {} : { degradedReason: task.degradedReason }),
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
    yield* observeIfTerminal(task, response);
    return response;
  });

  const refusalsSeen = new Map<string, number>();

  /** The coded refusal a failed child's result amounts to, or nothing for any other outcome. */
  const launchRefusalOf = Effect.fn("OrchestratorMcpService.launchRefusalOf")(function* (
    result: OrchestratorMcpDelegateTaskResult,
  ) {
    if (result.status !== "failed") return Option.none<OrchestratorMcpFailure>();
    const refusal = parseLaunchRefusal(result.summary);
    if (refusal === undefined) return Option.none<OrchestratorMcpFailure>();
    const key = `${refusal.model ?? ""}\0${refusal.option}=${refusal.value}`;
    const seen = (refusalsSeen.get(key) ?? 0) + 1;
    refusalsSeen.set(key, seen);
    return Option.some(
      launchRefusalFailure({
        refusal,
        effectiveOptions: result.options ?? [],
        knownIncident: knownIncidentFor(refusal, seen, yield* Clock.currentTimeMillis),
      }),
    );
  });

  /**
   * Waits up to LAUNCH_REFUSAL_WAIT_MS for the child's session to open. When the provider refused a
   * requested option in that time the caller gets a coded refusal, not a task id to find out
   * from; a slower open returns pending as before and the task carries the failure later.
   */
  const refuseLaunchOptions = Effect.fn("OrchestratorMcpService.refuseLaunchOptions")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    reader: TaskResultReader,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
  ): Effect.fn.Return<void, OrchestratorMcpFailure> {
    const settled = yield* restore(
      waitForTask(scope, taskId, reader, LAUNCH_REFUSAL_WAIT_MS, launchSettled),
    ).pipe(Effect.orElseSucceed(() => Option.none<OrchestratorMcpDelegateTaskResult>()));
    if (Option.isNone(settled)) return;
    const refused = yield* launchRefusalOf(settled.value);
    if (Option.isSome(refused)) return yield* refused.value;
  });

  /**
   * Blocks for `mode=wait`. A wait that ends without a terminal result, including an
   * interrupted tools/call, upgrades the wake so a later result still reaches the parent.
   */
  const awaitTask = Effect.fn("OrchestratorMcpService.awaitTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    reader: TaskResultReader,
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
          requestKey: taskId,
          operation: "delegated-task-completion-wake",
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
    const waited = yield* restore(waitForTask(scope, taskId, reader, timeoutMs, undefined)).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && delivered(exit.value) ? Effect.void : upgradeWake,
      ),
    );
    if (Option.isSome(waited) && delivered(waited)) return waited.value;
    return yield* restore(readTask(scope, taskId, Option.isNone(waited), reader));
  });

  /**
   * Has the command's runner stop it, which reports what happened: the command's end once it has
   * stopped, or that its cleanup is still pending when stopping takes longer. The response says
   * what the cancel did to the command's processes, as the task's result does.
   */
  const cancelCommandTask = Effect.fn("OrchestratorMcpService.cancelCommandTask")(function* (
    scope: McpThreadInvocationScope,
    input: OrchestratorMcpTaskCancelInput,
    current: OrchestratorMcpDelegateTaskResult,
  ): Effect.fn.Return<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure> {
    const settled = (task: OrchestratorMcpDelegateTaskResult) =>
      task.status === "completed" ||
      task.status === "failed" ||
      task.status === "cancelled" ||
      task.status === "interrupted"
        ? task.status
        : undefined;
    const done = settled(current);
    if (done !== undefined) return { taskId: current.taskId, status: done };
    const cancelled = yield* commandRunner
      .cancel({
        parentThreadId: scope.thread.threadId,
        taskId: current.taskId,
        reason: input.reason,
      })
      .pipe(Effect.result);
    const cleanup = cancelled._tag === "Success" ? cancelled.success : undefined;
    const withCleanup = cleanup === undefined ? {} : { cleanup };
    // The command's own end can land first; its result stands.
    const status = settled(yield* readTask(scope, current.taskId));
    if (status !== undefined) return { taskId: current.taskId, status, ...withCleanup };
    if (cancelled._tag === "Failure") return yield* cancelled.failure;
    return { taskId: current.taskId, status: "cancel_requested", ...withCleanup };
  });

  /**
   * A task with no child thread here, answered from its row: one in a linked environment,
   * whose follower records its result once its thread there ends, or a command, whose
   * runner records it once the command exits.
   */
  const readRecordedTask = Effect.fn("OrchestratorMcpService.readRecordedTask")(function* (
    scope: McpThreadInvocationScope,
    task: OrchestrationV2Subagent,
    waitTimedOut: boolean,
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    const status: OrchestratorMcpDelegateTaskResult["status"] =
      task.result === null
        ? task.status === "pending"
          ? "queued"
          : task.command !== undefined
            ? "running"
            : (yield* remoteDelegation.runStatus(scope, task)) === "starting"
              ? "starting"
              : "running"
        : task.status === "completed" ||
            task.status === "failed" ||
            task.status === "cancelled" ||
            task.status === "interrupted"
          ? task.status
          : "completed";
    const terminal = isTerminalTaskStatus(status);
    const reviewRound = reviewRoundText(task.review);
    return {
      taskId: task.id,
      childThreadId: null,
      ...(reviewRound === undefined ? {} : { reviewRound }),
      ...(task.remoteChild === undefined
        ? {}
        : {
            remoteChild: task.remoteChild,
            link: formatThreadLink(task.remoteChild, task.remoteChild.title),
            ...(task.modelSelection === undefined
              ? {}
              : { options: task.modelSelection.options ?? [] }),
          }),
      ...(task.command === undefined ? {} : { command: task.command }),
      childRunId: null,
      childNodeId: task.id,
      status,
      workState: terminal ? "result_available" : "working",
      hasPendingChildRuns: false,
      providerInstanceId: task.providerInstanceId,
      model: task.model,
      executedModel: task.executedModel ?? null,
      ...(task.degradedReason === undefined ? {} : { degradedReason: task.degradedReason }),
      summary: task.result ?? (status === "queued" ? (task.progress ?? null) : null),
      resultContextTransferId: null,
      latestTerminalRunId: null,
      latestTerminalStatus: terminal
        ? (status as OrchestratorMcpDelegateTaskResult["latestTerminalStatus"])
        : null,
      latestTerminalSummary: terminal ? task.result : null,
      latestTerminalResultContextTransferId: null,
      // Its questions and approvals are answered in the environment it runs in.
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut,
    };
  });

  const waitForTask = Effect.fn("OrchestratorMcpService.waitForTask")(
    function* (
      scope: McpThreadInvocationScope,
      taskId: NodeId,
      reader: TaskResultReader,
      _timeoutMs: number,
      until?: (result: OrchestratorMcpDelegateTaskResult) => boolean,
    ) {
      const wakes = until ?? endsTaskWait;
      const streamError = (error: unknown) =>
        failure(
          "orchestration_error",
          `Unable to watch delegated task ${taskId}: ${errorMessage(error)}`,
        );
      // One global cursor before both reads captures later events from either thread.
      const afterSequence = yield* threadManagement
        .getThreadEventSequence(scope.thread.threadId)
        .pipe(Effect.mapError(streamError));
      const initial = yield* readTask(scope, taskId, false, reader);
      if (wakes(initial)) {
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
        Stream.mapEffect(() => readTask(scope, taskId, false, reader)),
        Stream.filter(wakes),
        Stream.runHead,
      );
    },
    (effect, _scope, _taskId, _reader, timeoutMs, _until) =>
      effect.pipe(Effect.timeoutOption(Duration.millis(timeoutMs)), Effect.map(Option.flatten)),
  );

  const scheduledTaskWorkspaceStrategy = Effect.fn(
    "OrchestratorMcpService.scheduledTaskWorkspaceStrategy",
  )(function* (boundToThread: boolean, projectId: ProjectId) {
    if (boundToThread) return { type: "root" as const };
    const { workspaceRoot } = yield* requireProject(projectId);
    return yield* defaultWorktreeStrategy(gitDriver, workspaceRoot);
  });

  const requireScheduledTaskModel = Effect.fn("OrchestratorMcpService.requireScheduledTaskModel")(
    function* (selection: ModelSelection, boundToThread: boolean) {
      if (boundToThread)
        return yield* failure(
          "invalid_request",
          "A task bound to a thread always runs that thread's model; omit modelSelection.",
        );
      yield* requireVerifiedModelSelection(yield* loadProviders, selection);
    },
  );

  const requireScheduledTaskFallbacks = Effect.fn(
    "OrchestratorMcpService.requireScheduledTaskFallbacks",
  )(function* (selections: ReadonlyArray<ModelSelection> | undefined) {
    if (selections === undefined) return undefined;
    // A fallback can name an account of another machine, and a provider not installed here lists
    // only its built-in models, so only an installed one is checked here.
    const installed = (yield* loadProviders).filter((provider) => provider.installed);
    return yield* Effect.forEach(selections, (selection) =>
      requireRegisteredModelSelection(installed, selection),
    );
  });

  const scheduledTaskRunModes = Effect.fn("OrchestratorMcpService.scheduledTaskRunModes")(
    function* (task: ScheduledTask) {
      const modes: Array<{
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
        readonly modelSelection: ModelSelection;
      }> = [
        {
          runtimeMode: task.runtimeMode,
          interactionMode: task.interactionMode,
          modelSelection: task.modelSelection,
        },
      ];
      // Its check runs a command without approval, whatever modes its chat runs at.
      if (task.runCondition != null) {
        modes.push({
          runtimeMode: "full-access",
          interactionMode: "default",
          modelSelection: task.modelSelection,
        });
      }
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

  // A run that dispatched is still going while its chat works, and failed if the chat's last started run did.
  const lastRunOf = Effect.fn("OrchestratorMcpService.lastRunOf")(function* (task: ScheduledTask) {
    if (task.lastRunAt === null || task.lastRunStatus === "never") return null;
    const scheduledFor = task.lastRunScheduledFor;
    const occurrence = {
      at: task.lastRunAt,
      ...(scheduledFor === undefined
        ? {}
        : { occurrence: scheduledFor === null ? null : occurrenceOf(task, scheduledFor) }),
    };
    if (task.lastRunStatus === "running") return { ...occurrence, outcome: "working" as const };
    if (task.lastRunStatus === "failed") return { ...occurrence, outcome: "failed" as const };
    const threadId = task.lastRunThreadId;
    const records =
      threadId == null
        ? undefined
        : yield* threadManagement
            .getThreadRecords(threadId, ["runs", "subagents", "providerThreads"])
            .pipe(Effect.orElseSucceed(() => undefined));
    const runs = records?.runs ?? [];
    const launch =
      task.threadId === null ? runs.find((candidate) => candidate.ordinal === 1) : undefined;
    const run = {
      ...occurrence,
      ...(launch?.modelSelection === undefined ? {} : { modelSelection: launch.modelSelection }),
      ...(launch?.crossProviderFailoverFrom === undefined
        ? {}
        : { crossProviderFailover: "usageLimit" as const }),
    };
    const started = runs.filter((candidate) => candidate.startedAt !== null);
    // A queued run cancelled before it started says nothing about how the work ended.
    const latest = ThreadManagementService.latestRun({ runs: started.length > 0 ? started : runs });
    if (latest === undefined) return { ...run, outcome: "completed" as const };
    if (
      records !== undefined &&
      (yield* ThreadManagementService.threadStillWorking(threadManagement, records))
    ) {
      // A stalled chat holds no other machine back; the one it runs on stops it.
      const stalled = yield* ThreadManagementService.stalledWork(
        threadManagement,
        records,
        yield* DateTime.now,
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not check whether a scheduled task's last run stalled", {
            taskId: task.id,
            threadId,
            cause,
          }).pipe(Effect.as(undefined)),
        ),
      );
      if (stalled === undefined) return { ...run, outcome: "working" as const };
    }
    if (latest.status === "completed") return { ...run, outcome: "completed" as const };
    // A Stop from the user or an agent leaves an interrupt request; other machines leave it stopped.
    const stopped = yield* threadManagement
      .getThreadRecords(latest.threadId, ["turnItems"], {
        turnItemTypes: ["run_interrupt_request"],
        turnItemRunIds: [latest.id],
      })
      .pipe(
        Effect.map(({ turnItems }) => turnItems.length > 0),
        Effect.orElseSucceed(() => false),
      );
    return { ...run, outcome: "failed" as const, ...(stopped ? { stopped: true as const } : {}) };
  });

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
        /** The list's machine orders; read here when absent and the task needs them. */
        readonly machineOrders?: ReadonlyArray<ScheduledTaskProjectMachineOrder>;
        /** Only a list that asked for prompts returns them; a write result never echoes the prompt. */
        readonly includePrompt?: boolean;
        /** Only creation returns the URL; lists and updates leave it to Settings. */
        readonly revealsWebhookUrl?: boolean;
      },
      task: ScheduledTask,
    ) {
      const machineOrders =
        caller.machineOrders ??
        (task.shared?.runOn === "one"
          ? yield* scheduledTasks.list({ resolveModels: false }).pipe(
              Effect.map((listed) => listed.projectMachineOrders ?? []),
              Effect.orElseSucceed((): ReadonlyArray<ScheduledTaskProjectMachineOrder> => []),
            )
          : []);
      const modes = yield* scheduledTaskRunModes(task).pipe(Effect.option);
      const mayRun =
        caller.revealsWebhookUrl === true &&
        Option.isSome(modes) &&
        modes.value.every((mode) => withinLimits(caller.limits, mode)) &&
        (caller.parent === undefined
          ? scope.client?.access !== "read-only"
          : Exit.isSuccess(yield* Effect.exit(assertLiveCaller(scope, caller.parent))));
      return scheduledTaskSummary(
        Option.isNone(modes)
          ? task
          : { ...task, modelSelection: modes.value.at(-1)?.modelSelection ?? task.modelSelection },
        mayRun,
        yield* lastRunOf(task),
        yield* scheduledTasks.liveRuns(task).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not count a scheduled task's live runs", {
              taskId: task.id,
              error,
            }).pipe(Effect.as(null)),
          ),
        ),
        machineOrders,
        caller.includePrompt === true,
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
      .list({ resolveModels: false })
      .pipe(
        Effect.mapError((error) =>
          failure("orchestration_error", `Could not load scheduled task: ${error.message}`),
        ),
      );
    const task = tasks.find((candidate) => candidate.id === scheduledTaskId);
    if (task === undefined) {
      return yield* failure("task_not_found", `Scheduled task ${scheduledTaskId} was not found.`);
    }
    yield* assertScheduledTaskWithinLimits(task, limits);
    return task;
  });

  const assertScheduledTaskWithinLimits = Effect.fn(
    "OrchestratorMcpService.assertScheduledTaskWithinLimits",
  )(function* (
    task: ScheduledTask,
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
  ) {
    yield* requireScheduledTaskWithinLimits(task, limits);
  });

  /**
   * Machines a shared task may exclude: those its copies can reach, which are the machines this
   * environment links to, those in the project's machine order and those that pull shared tasks
   * from here, plus any it already excludes. This machine is refused, since the task would
   * vanish from the place it is saved.
   */
  const assertExcludableMachines = Effect.fn("OrchestratorMcpService.assertExcludableMachines")(
    function* (
      scope: McpInvocationScope,
      excluded: ReadonlyArray<EnvironmentId>,
      stored: ScheduledTask["shared"] | undefined,
      projectId: ProjectId,
    ) {
      if (excluded.includes(scope.environmentId)) {
        return yield* failure(
          "invalid_request",
          `excludedMachines includes this machine (${scope.environmentId}). A task can't be excluded from the machine it is saved on.`,
        );
      }
      const known = new Set<string>(stored?.excludedEnvironmentIds ?? []);
      for (const link of yield* peerLinks.listStored.pipe(
        Effect.mapError((error) =>
          failure("orchestration_error", `Could not read linked environments: ${error.message}`),
        ),
      )) {
        known.add(link.environmentId);
      }
      const unknown = excluded.filter((id) => !known.has(id));
      if (unknown.length === 0) return;
      for (const id of yield* scheduledTasks
        .knownMachineIds(projectId)
        .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)))) {
        known.add(id);
      }
      const stillUnknown = unknown.filter((id) => !known.has(id));
      if (stillUnknown.length > 0) {
        return yield* failure(
          "invalid_request",
          `excludedMachines names ${stillUnknown.join(", ")}, which no copy of this task reaches: this environment does not link to it, it is not in the project's machine order, and it has not pulled shared tasks from here in the last 30 days. Use environmentId values from t3_environment_links.`,
        );
      }
    },
  );

  /** A machine order names this machine and machines a one-machine task's copies can reach. */
  const assertOrderableMachines = Effect.fn("OrchestratorMcpService.assertOrderableMachines")(
    function* (
      scope: McpInvocationScope,
      order: ReadonlyArray<EnvironmentId>,
      projectId: ProjectId,
    ) {
      const known = new Set<string>([scope.environmentId]);
      for (const link of yield* peerLinks.listStored.pipe(
        Effect.mapError((error) =>
          failure("orchestration_error", `Could not read linked environments: ${error.message}`),
        ),
      )) {
        known.add(link.environmentId);
      }
      if (order.every((id) => known.has(id))) return;
      for (const id of yield* scheduledTasks
        .knownMachineIds(projectId)
        .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)))) {
        known.add(id);
      }
      const unknown = order.filter((id) => !known.has(id));
      if (unknown.length > 0) {
        return yield* failure(
          "invalid_request",
          `machineOrder names ${unknown.join(", ")}, which is not this machine (${scope.environmentId}), not linked from it, not in the project's machine order and has not pulled shared tasks from here in the last 30 days. Use environmentId values from t3_environment_links.`,
        );
      }
    },
  );

  // A child bound to the parent's checkout, or started from its commit, needs that checkout to exist.
  const requireLiveParentCheckout = Effect.fn("OrchestratorMcpService.requireLiveParentCheckout")(
    function* (thread: { readonly projectId: ProjectId; readonly worktreePath: string | null }) {
      if (thread.worktreePath === null) return;
      const project = yield* requireProject(thread.projectId);
      if (
        yield* isLiveThreadCheckout(
          gitDriver,
          fileSystem,
          project.workspaceRoot,
          thread.worktreePath,
        )
      )
        return;
      return yield* failure(
        "invalid_request",
        `This thread's worktree ${thread.worktreePath} no longer exists, so a child cannot run in it. Launch the work with t3_thread_launch and workspaceStrategy "worktree" instead.`,
      );
    },
  );

  interface AdmittedDelegation {
    readonly scope: McpThreadInvocationScope;
    readonly parentRun: TaskResultReader;
    readonly taskId: NodeId;
    readonly existingForScopeKey: boolean;
  }
  const service: Omit<OrchestratorMcpServiceShape, "delegateTask"> & {
    readonly admitDelegation: (
      ...args: Parameters<OrchestratorMcpServiceShape["delegateTask"]>
    ) => Effect.Effect<
      Effect.Effect<AdmittedDelegation, OrchestratorMcpFailure>,
      OrchestratorMcpFailure
    >;
  } = {
    scheduleTask: Effect.fn("OrchestratorMcpService.scheduleTask")(function* (scope, input) {
      if (Object.is(input.modelSelection, null)) {
        return yield* failure("invalid_request", NULL_SCHEDULE_MODEL_SELECTION_MESSAGE);
      }
      if (input.modelSelection !== undefined && input.followsDefaultModel === true) {
        return yield* failure(
          "invalid_request",
          "modelSelection cannot be combined with followsDefaultModel:true. Choose an own model or follow the default.",
        );
      }

      const { parent, limits } = yield* loadCaller(scope, ["runs"]);
      if (
        input.runCondition != null &&
        !withinLimits(limits, { runtimeMode: "full-access", interactionMode: "default" })
      ) {
        return yield* failure("runtime_mode_escalation_denied", RUN_CONDITION_NEEDS_FULL_ACCESS);
      }
      const projectId = yield* resolveProjectTarget(parent, input.projectId);
      yield* assertLiveCallerForOtherProject(scope, parent, projectId);
      const project = yield* requireProject(projectId);
      if (input.oneMachine === true && input.shared !== true) {
        return yield* failure("invalid_request", ONE_MACHINE_NEEDS_SHARED);
      }
      if (input.excludedMachines !== undefined && input.shared !== true) {
        return yield* failure("invalid_request", EXCLUDED_MACHINES_NEED_SHARED);
      }
      if (
        (input.machineOrder !== undefined || input.machineWitness !== undefined) &&
        input.oneMachine !== true
      ) {
        return yield* failure("invalid_request", MACHINE_ORDER_NEEDS_ONE_MACHINE);
      }
      if (input.prompt !== undefined && input.promptFile != null) {
        return yield* failure("invalid_request", PROMPT_AND_PROMPT_FILE);
      }
      if (input.catchUpMissedRun !== undefined && input.schedule.type !== "fixed_time") {
        return yield* failure("invalid_request", CATCH_UP_NEEDS_FIXED_TIME);
      }
      if (input.shared === true && input.bindToCurrentThread === true) {
        return yield* failure(
          "invalid_request",
          "A shared task starts a new thread on each machine, so it can't be bound to this thread.",
        );
      }
      const bindToCurrentThread =
        input.bindToCurrentThread ??
        (input.shared !== true && parent !== undefined && parent.thread.projectId === projectId);
      if (bindToCurrentThread && (parent === undefined || parent.thread.projectId !== projectId)) {
        return yield* failure(
          "invalid_request",
          parent === undefined
            ? "bindToCurrentThread needs an agent running inside a T3.CodeShip thread."
            : "bindToCurrentThread binds to this thread, which belongs to a different project.",
        );
      }
      if (input.modelSelection !== undefined)
        yield* requireScheduledTaskModel(input.modelSelection, bindToCurrentThread);
      const fallbackModelSelections = yield* requireScheduledTaskFallbacks(
        input.fallbackModelSelections,
      );
      const modelSelection =
        input.modelSelection ??
        parent?.thread.modelSelection ??
        resolveScheduledTaskDefaultModelSelection(yield* readSettings, projectId, project) ??
        (yield* projectDefaultModelSelection(project));
      const derivedTitle = (input.prompt ?? input.promptFile ?? "").split("\n")[0]?.trim() ?? "";
      const title =
        input.title ??
        (derivedTitle.length > 0
          ? derivedTitle.slice(0, 80).replace(/[\uD800-\uDBFF]$/, "")
          : "Scheduled task");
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
      const replay =
        commandId === undefined
          ? undefined
          : { id: ScheduledTaskId.make(`scheduled-task:${commandId}`), commandId };
      let replayed: ScheduledTask | undefined;
      if (replay !== undefined) {
        // A replay saves over the task it created, which the user may have
        // since raised above this caller's modes.
        const { tasks } = yield* scheduledTasks
          .list()
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not load scheduled task: ${error.message}`),
            ),
          );
        replayed = tasks.find((task) => task.id === replay.id);
        if (replayed !== undefined) yield* assertScheduledTaskWithinLimits(replayed, limits);
      }
      if (input.excludedMachines !== undefined) {
        yield* assertExcludableMachines(scope, input.excludedMachines, replayed?.shared, projectId);
      }
      if (input.machineOrder !== undefined) {
        yield* assertOrderableMachines(scope, input.machineOrder, projectId);
      }
      const upsertInput: ScheduledTaskUpsertInput = {
        title,
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
        ...(input.promptFile === undefined ? {} : { promptFile: input.promptFile }),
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
        ...(fallbackModelSelections === undefined ? {} : { fallbackModelSelections }),
        followsDefaultModel: input.followsDefaultModel ?? input.modelSelection === undefined,
        runtimeMode: limits.runtimeMode,
        interactionMode: limits.interactionMode,
        createdBy: "agent",
        creationSource: "mcp",
        ...(input.placement === undefined ? {} : { placement: input.placement }),
        ...(input.catchUpMissedRun === undefined
          ? {}
          : { catchUpMissedRun: input.catchUpMissedRun }),
        ...(input.group === undefined ? {} : { group: input.group }),
        ...(input.delegateProviders === undefined
          ? {}
          : { delegateProviders: input.delegateProviders }),
        ...(input.maxLiveRuns === undefined ? {} : { maxLiveRuns: input.maxLiveRuns }),
        ...(input.capExemption === undefined ? {} : { capExemption: input.capExemption }),
        ...(input.routingConstraints === undefined
          ? {}
          : { routingConstraints: input.routingConstraints }),
        // A replay saves over the task it created: what it does not mention stays.
        ...(input.shared === true ? { shared: sharedChoice(input, replayed?.shared) } : {}),
        ...(input.runCondition === undefined ? {} : { runCondition: input.runCondition }),
        ...replay,
        // The replay was read above; a change since then must not be overwritten by it.
        ...(replayed?.revision === undefined ? {} : { expectedRevision: replayed.revision }),
      };
      const { task } = yield* scheduledTasks
        .upsert(upsertInput, scheduledTaskChanger(scope))
        .pipe(
          Effect.mapError((error) =>
            error.reason !== undefined
              ? failure("invalid_request", error.message)
              : failure("orchestration_error", `Could not schedule task: ${error.message}`),
          ),
        );
      return yield* summarizeScheduledTask(
        scope,
        { parent, limits, revealsWebhookUrl: true },
        task,
      );
    }),
    listScheduledTasks: Effect.fn("OrchestratorMcpService.listScheduledTasks")(
      function* (scope, input) {
        const { parent, limits } = yield* loadCaller(scope, ["runs"]);
        // A named task is found outside the caller's own project unless a project is asked for.
        const projectId =
          input.projectId ??
          (input.scheduledTaskId === undefined ? parent?.thread.projectId : undefined);
        const includePrompt = input.includePrompt === true || input.scheduledTaskId !== undefined;
        const { tasks, projectMachineOrders } = yield* scheduledTasks
          .list()
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not list scheduled tasks: ${error.message}`),
            ),
          );
        const runCounts = yield* scheduledTasks
          .recentRunCounts()
          .pipe(
            Effect.mapError((error) =>
              failure(
                "orchestration_error",
                `Could not count scheduled task runs: ${error.message}`,
              ),
            ),
          );
        // A notice that cannot be read must never hide the tasks it is about.
        const memoryStarvation = yield* scheduledTasks.memoryStarvation.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not read memory refusals", { cause }).pipe(Effect.as(null)),
          ),
        );
        return {
          tasks: yield* Effect.forEach(
            tasks
              .filter((task) => projectId === undefined || task.projectId === projectId)
              .filter(
                (task) => input.scheduledTaskId === undefined || task.id === input.scheduledTaskId,
              ),
            (task) =>
              summarizeScheduledTask(
                scope,
                { parent, limits, machineOrders: projectMachineOrders ?? [], includePrompt },
                task,
              ).pipe(
                Effect.map((summary) => ({
                  ...summary,
                  ...(scope.client?.linked && task.runSummary
                    ? { createdAt: task.createdAt, runSummary: task.runSummary }
                    : {}),
                  runCounts: runCounts.get(task.id) ?? NO_RECENT_RUN_COUNTS,
                })),
              ),
          ),
          claimProtocol: SCHEDULED_TASK_CLAIM_PROTOCOL,
          ...(memoryStarvation === null ? {} : { memoryStarvation }),
        };
      },
    ),
    sharedScheduledTasks: Effect.fn("OrchestratorMcpService.sharedScheduledTasks")(
      function* (scope, input) {
        // Anyone who may read can ask, so only a peer link signed in as that machine is recorded
        // as one that receives copies, which a task may then leave out.
        const recordPuller =
          scope.client?.linked === true && scope.client.linkedFrom === input.forEnvironmentId;
        return yield* scheduledTasks
          .sharedCopies(input.forEnvironmentId, {
            recordPuller,
            ...(input.supportsDrainCapExemption === undefined
              ? {}
              : { supportsDrainCapExemption: input.supportsDrainCapExemption }),
          })
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not read shared tasks: ${error.message}`),
            ),
          );
      },
    ),
    claimScheduledTaskOccurrence: Effect.fn("OrchestratorMcpService.claimScheduledTaskOccurrence")(
      function* (scope, input) {
        // A machine may take an occurrence only for itself, or hand on one it holds.
        const caller = scope.client?.linked === true ? scope.client.linkedFrom : undefined;
        if (caller === undefined || (input.holder !== caller && input.replaces !== caller)) {
          return yield* failure(
            "capability_denied",
            "Only a linked machine can claim a shared task run, for itself or from itself.",
          );
        }
        // A takeover needs the holder's own copy to agree: once the holder gave it up or its run failed.
        const task =
          input.replaces === null || input.replaces === caller
            ? undefined
            : (yield* scheduledTasks
                .list({ resolveModels: false })
                .pipe(
                  Effect.mapError((error) =>
                    failure("orchestration_error", `Could not read the task: ${error.message}`),
                  ),
                )).tasks.find((candidate) => candidate.id === input.scheduledTaskId);
        const lastRun = task === undefined ? null : yield* lastRunOf(task);
        const holder = yield* scheduledTasks
          .claimOccurrence({
            taskId: input.scheduledTaskId,
            occurrence: input.occurrence,
            holder: input.holder,
            replaces: input.replaces,
            by: caller,
            lastRunFailed: lastRun?.outcome === "failed" && lastRun.stopped !== true,
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "orchestration_error",
                `Could not claim the shared task run: ${error.message}`,
              ),
            ),
          );
        return { holder };
      },
    ),
    reportScheduledRun: Effect.fn("OrchestratorMcpService.reportScheduledRun")(
      function* (scope, input) {
        if (scope.thread === undefined) {
          return yield* failure(
            "capability_denied",
            "Only the chat of a scheduled run can report its result.",
          );
        }
        return yield* scheduledTasks
          .reportRunResult({ threadId: scope.thread.threadId, ...input })
          .pipe(
            Effect.mapError((error) =>
              failure("invalid_request", `Could not report the run: ${error.message}`),
            ),
          );
      },
    ),
    updateScheduledTask: Effect.fn("OrchestratorMcpService.updateScheduledTask")(
      function* (scope, input) {
        if (Object.is(input.modelSelection, null)) {
          return yield* failure("invalid_request", NULL_SCHEDULE_MODEL_SELECTION_MESSAGE);
        }
        if (input.modelSelection !== undefined && input.followsDefaultModel === true) {
          return yield* failure(
            "invalid_request",
            "modelSelection cannot be combined with followsDefaultModel:true. Choose an own model or follow the default.",
          );
        }

        const { parent, limits } = yield* loadCaller(scope, ["runs"]);
        if (
          input.runCondition != null &&
          !withinLimits(limits, { runtimeMode: "full-access", interactionMode: "default" })
        ) {
          return yield* failure("runtime_mode_escalation_denied", RUN_CONDITION_NEEDS_FULL_ACCESS);
        }
        const existing = yield* loadScheduledTask(input.scheduledTaskId, limits);
        yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
        const sharedAfter = input.shared ?? existing.shared != null;
        if (input.oneMachine === true && !sharedAfter) {
          return yield* failure("invalid_request", ONE_MACHINE_NEEDS_SHARED);
        }
        if (input.machineOrder !== undefined || input.machineWitness !== undefined) {
          const oneMachineAfter =
            sharedAfter && (input.oneMachine ?? existing.shared?.runOn === "one");
          if (!oneMachineAfter) {
            return yield* failure("invalid_request", MACHINE_ORDER_NEEDS_ONE_MACHINE);
          }
        }
        if (input.machineOrder !== undefined) {
          yield* assertOrderableMachines(scope, input.machineOrder, existing.projectId);
        }
        if (input.prompt !== undefined && input.promptFile != null) {
          return yield* failure("invalid_request", PROMPT_AND_PROMPT_FILE);
        }
        if (
          input.prompt !== undefined &&
          input.promptFile === undefined &&
          existing.promptFile != null
        ) {
          return yield* failure(
            "invalid_request",
            `This task reads its prompt from ${existing.promptFile.path}. To give it a prompt instead, pass promptFile: null with prompt.`,
          );
        }
        if (input.excludedMachines !== undefined) {
          if (!sharedAfter) return yield* failure("invalid_request", EXCLUDED_MACHINES_NEED_SHARED);
          yield* assertExcludableMachines(
            scope,
            input.excludedMachines,
            existing.shared,
            existing.projectId,
          );
        }
        if (
          input.catchUpMissedRun !== undefined &&
          (input.schedule ?? existing.schedule).type !== "fixed_time"
        ) {
          return yield* failure("invalid_request", CATCH_UP_NEEDS_FIXED_TIME);
        }
        if (input.bindToCurrentThread === true && sharedAfter) {
          return yield* failure(
            "invalid_request",
            "A shared task starts a new thread on each machine, so it can't be bound to this thread.",
          );
        }
        if (
          input.bindToCurrentThread === true &&
          (parent === undefined || parent.thread.projectId !== existing.projectId)
        ) {
          return yield* failure(
            "invalid_request",
            parent === undefined
              ? "bindToCurrentThread needs an agent running inside a T3.CodeShip thread."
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
        if (input.modelSelection !== undefined)
          yield* requireScheduledTaskModel(input.modelSelection, threadId !== null);
        const fallbackModelSelections = yield* requireScheduledTaskFallbacks(
          input.fallbackModelSelections,
        );
        // Update workspace strategy on rebinding so unbound root tasks cannot run in the shared checkout.
        const workspaceStrategy =
          (threadId === null) === (existing.threadId === null)
            ? existing.workspaceStrategy
            : yield* scheduledTaskWorkspaceStrategy(threadId !== null, existing.projectId);
        const upsertInput: ScheduledTaskUpsertInput = {
          id: existing.id,
          requireExisting: true,
          // Built from `existing`: a change made since it was read must not be overwritten.
          ...(existing.revision === undefined ? {} : { expectedRevision: existing.revision }),
          title: input.title ?? existing.title,
          ...(input.description === undefined ? {} : { description: input.description }),
          prompt: input.prompt ?? existing.prompt,
          ...(input.promptFile === undefined ? {} : { promptFile: input.promptFile }),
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
          modelSelection: input.modelSelection ?? existing.modelSelection,
          ...(fallbackModelSelections === undefined ? {} : { fallbackModelSelections }),
          followsDefaultModel:
            input.followsDefaultModel ??
            (input.modelSelection === undefined ? (existing.followsDefaultModel ?? false) : false),
          runtimeMode: existing.runtimeMode,
          interactionMode: existing.interactionMode,
          createdBy: existing.createdBy,
          creationSource: existing.creationSource,
          ...(input.placement === undefined ? {} : { placement: input.placement }),
          ...(input.runCondition === undefined ? {} : { runCondition: input.runCondition }),
          ...(input.catchUpMissedRun === undefined
            ? {}
            : { catchUpMissedRun: input.catchUpMissedRun }),
          ...(input.group === undefined ? {} : { group: input.group }),
          ...(input.delegateProviders === undefined
            ? {}
            : { delegateProviders: input.delegateProviders }),
          ...(input.maxLiveRuns === undefined ? {} : { maxLiveRuns: input.maxLiveRuns }),
          ...(input.capExemption === undefined ? {} : { capExemption: input.capExemption }),
          ...(input.routingConstraints === undefined
            ? {}
            : { routingConstraints: input.routingConstraints }),
          // Omitted keeps the stored choice.
          ...(input.shared === false
            ? { shared: null }
            : sharedAfter &&
                (input.shared === true ||
                  input.oneMachine !== undefined ||
                  input.excludedMachines !== undefined ||
                  input.machineOrder !== undefined ||
                  input.machineWitness !== undefined)
              ? { shared: sharedChoice(input, existing.shared) }
              : {}),
        };
        const { task } = yield* scheduledTasks
          .upsert(upsertInput, scheduledTaskChanger(scope))
          .pipe(
            Effect.mapError((error) =>
              error.reason !== undefined
                ? failure("invalid_request", error.message)
                : failure(
                    "orchestration_error",
                    `Could not update scheduled task: ${error.message}`,
                  ),
            ),
          );
        return yield* summarizeScheduledTask(scope, { parent, limits }, task);
      },
    ),
    deleteScheduledTask: Effect.fn("OrchestratorMcpService.deleteScheduledTask")(
      function* (scope, input) {
        const { parent, limits } = yield* loadCaller(scope, ["runs"]);
        const existing = yield* loadScheduledTask(input.scheduledTaskId, limits);
        yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
        yield* scheduledTasks
          .delete({
            id: existing.id,
            ...(existing.revision === undefined ? {} : { expectedRevision: existing.revision }),
          })
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not delete scheduled task: ${error.message}`),
            ),
          );
        return { scheduledTaskId: existing.id, deleted: true };
      },
    ),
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
              if (item?.type === "secret_request" && item.secretStatus !== "pending") {
                return item.secretStatus;
              }
              const current = projection.runs.find((candidate) => candidate.id === runId);
              if (current === undefined || isOrchestrationV2TerminalRunStatus(current.status)) {
                yield* record("cancelled");
                return "cancelled" as const;
              }
              // A steering restart replaced the run's root, so this request belonged to
              // the superseded attempt: its card can never be answered into that attempt,
              // and the call must stop blocking the agent's turn.
              if (current.rootNodeId !== nodeId) {
                yield* record("cancelled");
                return "cancelled" as const;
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
      const status = Option.isSome(answered)
        ? answered.value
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

    askUser: Effect.fn("OrchestratorMcpService.askUser")(function* (scope, input) {
      const { scope: threadScope, parent } = yield* loadThreadCaller(scope, "ask_user");
      const threadId = threadScope.thread.threadId;
      const run = ThreadManagementService.latestActiveRun(parent);
      if (run === undefined || run.providerInstanceId !== threadScope.thread.providerInstanceId) {
        return yield* failure(
          "parent_not_active",
          "Asking the user requires an active run owned by this MCP provider session.",
        );
      }
      const key = yield* requestKey(input.clientRequestId);
      const requestId = RuntimeRequestId.make(
        `runtime-request:ask-user:${stablePart(threadId)}:${stablePart(key)}`,
      );
      yield* threadManagement
        .dispatch({
          type: "user_input_request.record",
          commandId: stableCommandId({ scope, requestKey: key, operation: "ask-user" }),
          threadId,
          runId: run.id,
          requestId,
          questions: input.questions.map((question, index) => ({
            id: `q${index + 1}`,
            header: question.header ?? "Question",
            question: question.question,
            options: (question.options ?? []).map((option) => ({
              label: option.label,
              description: option.description ?? option.label,
            })),
            ...(question.multiSelect === true ? { multiSelect: true } : {}),
          })),
        })
        .pipe(
          Effect.mapError((error) =>
            failure("orchestration_error", `Could not ask the user: ${errorMessage(error)}`),
          ),
        );
      return { status: "asked" as const, requestId };
    }),

    capabilities: Effect.fn("OrchestratorMcpService.capabilities")(function* (scope, input = {}) {
      const { parent, limits } = yield* loadCaller(scope, []);
      const [
        {
          orchestrationCapableInstanceIds,
          settings,
          providers,
          checking,
          availability,
          redemptions,
          accountSpend,
          publishedAtMs,
        },
        capacity,
      ] = yield* Effect.all(
        [
          Effect.gen(function* () {
            const cwd = parent === undefined ? undefined : yield* parentWorkspaceCwd(parent);
            const machineProviders = yield* loadProviders;
            const unscanned =
              cwd === undefined
                ? []
                : machineProviders.filter(
                    (provider) =>
                      provider.enabled &&
                      !provider.workspaceSnapshots?.some((snapshot) => snapshot.cwd === cwd),
                  );
            if (cwd !== undefined && unscanned.length > 0) {
              yield* Effect.forEach(
                unscanned,
                (provider) => scanWorkspace(provider.instanceId, cwd),
                {
                  concurrency: "unbounded",
                  discard: true,
                },
              );
            }
            const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
            const settings = yield* readSettings;
            const shouldRefreshUsage = input.usage === true || Option.isSome(accountRouting);
            const { providers: recheckedProviders, checking } = yield* loadProvidersRechecked(
              shouldRefreshUsage
                ? (provider) =>
                    orchestrationCapableInstanceIds.has(provider.instanceId) &&
                    canAccountRun(provider, settings, parent?.thread.projectId ?? null, {
                      background: true,
                    })
                : undefined,
              input.usage === true ? undefined : CAPABILITIES_USAGE_LIMIT_REFRESH_WAIT_MS,
            );
            const providers = withWorkspaceModels(recheckedProviders, cwd);
            const availability = Option.isNone(accountRouting)
              ? {
                  accounts: new Map<ProviderInstanceId, string | null>(),
                  estimated: new Set<ProviderInstanceId>(),
                  models: new Map<ProviderInstanceId, ReadonlySet<string>>(),
                  credits: new Map<ProviderInstanceId, ProviderCreditUse>(),
                  grants: new Map<ProviderInstanceId, ProviderCreditGrant>(),
                }
              : yield* accountRouting.value.limits({ requesterThreadId: parent?.thread.id });
            const redemptions =
              input.usage === true && Option.isSome(usageResetRedeemer)
                ? yield* usageResetRedeemer.value.lastRedemptions
                : new Map<string, OrchestratorMcpLastRedemption>();
            const accountSpend =
              input.usage === true && Option.isSome(apiCreditUsage)
                ? yield* apiCreditUsage.value.read(providers.filter(publishesUsage))
                : new Map<ProviderInstanceId, NonNullable<ServerProvider["payPerUse"]>>();
            // Read after the re-check, so no reading is newer than the time the reset rule decides at.
            const publishedAtMs = yield* Clock.currentTimeMillis;
            return {
              orchestrationCapableInstanceIds,
              settings,
              providers,
              checking,
              availability,
              redemptions,
              accountSpend,
              publishedAtMs,
            };
          }),
          readCapacity().pipe(
            Effect.map((capacity) => {
              if (scope.thread === undefined) return capacity;
              const { implementationSlotHoldersByRepo: _holders, ...rest } = capacity;
              return rest;
            }),
          ),
        ],
        { concurrency: "unbounded" },
      );
      const inherited = parent?.thread.modelSelection;
      const inheritedProvider = providers.find(
        (provider) => provider.instanceId === inherited?.instanceId,
      );
      const inheritedDescriptors =
        inheritedProvider === undefined || inherited === undefined
          ? undefined
          : findAdvertisedModel(inheritedProvider, inherited.model)?.capabilities
              ?.optionDescriptors;
      const searchTerms = input.search?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
      return {
        parentThreadId: parent?.thread.id ?? null,
        inheritedProviderInstanceId: inherited?.instanceId ?? null,
        inheritedModel: inherited?.model ?? null,
        inheritedOptions: acceptedOptionSelections(inheritedDescriptors, inherited?.options) ?? [],
        runtimeMode: limits.runtimeMode,
        interactionMode: limits.interactionMode,
        ...(searchTerms.length === 0 ? {} : { search: input.search }),
        providers: providers.map((provider) => {
          const constraints = [
            ...providerConstraints(
              provider,
              orchestrationCapableInstanceIds.has(provider.instanceId),
            ),
          ];
          if (
            provider.enabled &&
            parent != null &&
            !resolveProjectProviderInstanceEnabled(
              settings,
              parent.thread.projectId,
              provider.instanceId,
            )
          ) {
            constraints.push("Disabled for this project.");
          }
          if (
            provider.enabled &&
            !isProviderInstanceBackgroundAllowed(settings, provider.instanceId)
          ) {
            constraints.push("Reserved for interactive chats only (background runs disabled).");
          }
          // A usable provider whose usage reading is still being taken stays usable.
          if (constraints.length > 0 && checking.has(provider.instanceId)) {
            constraints.push(STILL_CHECKING);
          }
          const limitedUntil = availability.accounts.get(provider.instanceId);
          const prepaidCredits = availability.credits.get(provider.instanceId);
          const prepaidCreditGrant = availability.grants.get(provider.instanceId);
          const { listed, omitted } = listCapabilityModels({
            provider,
            preferences: settings.providerModelPreferences?.[provider.instanceId],
            searchTerms,
            isPinned: (model) =>
              model.isCustom ||
              (inherited?.instanceId === provider.instanceId && inherited.model === model.slug) ||
              (settings.favorites ?? []).some(
                (favorite) =>
                  favorite.provider === provider.instanceId && favorite.model === model.slug,
              ),
          });
          return {
            providerInstanceId: provider.instanceId,
            driverKind: provider.driver,
            displayName: provider.displayName ?? null,
            models: listed.map((model) => {
              const options = model.capabilities?.optionDescriptors ?? [];
              return {
                id: model.slug,
                ...(limitedUntil === undefined &&
                availability.models.get(provider.instanceId)?.has(model.slug)
                  ? { usageLimited: true as const }
                  : {}),
                ...(model.name.toLowerCase() === model.slug.toLowerCase()
                  ? {}
                  : { label: model.name }),
                ...(options.length === 0 ? {} : { options: options.map(capabilityModelOption) }),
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
            ...(limitedUntil === undefined ? {} : { usageLimited: true as const }),
            ...(limitedUntil == null ? {} : { limitedUntil }),
            ...(limitedUntil != null && availability.estimated.has(provider.instanceId)
              ? { limitedUntilEstimated: true as const }
              : {}),
            ...(prepaidCredits === undefined ? {} : { prepaidCredits }),
            ...(prepaidCreditGrant === undefined ? {} : { prepaidCreditGrant }),
            ...(input.usage === true && publishesUsage(provider)
              ? providerUsageFields(provider, {
                  limited: limitedUntil !== undefined,
                  redemptions,
                  credits: prepaidCredits ?? null,
                  nowMs: publishedAtMs,
                  maxWaitHours: settings.maxPlanResetWaitHours,
                  credit: accountSpend.get(provider.instanceId),
                })
              : {}),
          };
        }),
        ...(input.usage === true
          ? {
              maxWaitHours: settings.maxPlanResetWaitHours,
              redeemUsageResets: settings.redeemUsageResets,
            }
          : {}),
        capacity: {
          ...capacity,
          bootId: ServerEnvironment.bootId,
          ...(scope.client?.linked !== true &&
          Option.isSome(repoConcurrencyAdmission) &&
          repoConcurrencyAdmission.value.parkedImplementationSlots
            ? {
                parkedImplementationSlots:
                  yield* repoConcurrencyAdmission.value.parkedImplementationSlots,
              }
            : {}),
          ...(Option.isSome(repoConcurrencyAdmission) &&
          repoConcurrencyAdmission.value.lastObservedFleetSeats
            ? {
                lastObservedFleetSeats:
                  yield* repoConcurrencyAdmission.value.lastObservedFleetSeats,
              }
            : {}),
          ...(Option.isSome(repoConcurrencyAdmission) &&
          repoConcurrencyAdmission.value.recentDecisions
            ? {
                recentAdmissionDecisions: yield* repoConcurrencyAdmission.value.recentDecisions,
              }
            : {}),
        },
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
    admitDelegation: Effect.fn("OrchestratorMcpService.admitDelegation")(
      function* (callerScope, input) {
        if (Object.is(input.target, null)) {
          return yield* failure(
            "invalid_request",
            'Invalid argument "target": must be an object or omitted, not null. Omit "target" to inherit the parent model or use Auto.',
          );
        }
        yield* requireCapability(callerScope);
        const scope = yield* requireThreadScope(callerScope, "delegate_task");
        const reviewTarget = input.reviewTarget;
        const remoteEnvironmentId = PeerForwarding.remoteTarget(scope, input.target?.environmentId);
        const isRemoteTarget = remoteEnvironmentId !== undefined;
        const worktreeCommit = input.worktreeCommit;
        if (worktreeCommit !== undefined && input.isolation !== "worktree") {
          return yield* failure("invalid_request", 'worktreeCommit requires isolation "worktree".');
        }
        if (worktreeCommit !== undefined && reviewTarget !== undefined) {
          return yield* failure("invalid_request", "Pass either worktreeCommit or reviewTarget.");
        }
        const worktreeTarget =
          worktreeCommit === undefined
            ? undefined
            : {
                commit: worktreeCommit,
                ...(input.target?.projectId === undefined
                  ? {}
                  : { projectId: input.target.projectId }),
                ...(remoteEnvironmentId === undefined
                  ? {}
                  : { environmentId: remoteEnvironmentId }),
              };
        const matchesWorktreeTarget = (task: OrchestrationV2Subagent) =>
          task.worktreeTarget?.commit === worktreeTarget?.commit &&
          task.worktreeTarget?.projectId === worktreeTarget?.projectId &&
          task.worktreeTarget?.environmentId === worktreeTarget?.environmentId;
        if (reviewTarget !== undefined) {
          if (!path.isAbsolute(reviewTarget.path)) {
            return yield* failure(
              "invalid_request",
              "reviewTarget.path must be an absolute checkout path.",
            );
          }
          if (isRemoteTarget || typeof input.isolation === "object") {
            return yield* failure(
              "invalid_request",
              "reviewTarget requires a review on this machine with shared or worktree isolation.",
            );
          }
          const outputProblem = outputRequestProblem(reviewVerdictSchema(reviewTarget), {
            text: input.task,
          });
          if (outputProblem !== null) return yield* failure("invalid_request", outputProblem);
        }
        if (input.workflowParticipation?.rounds !== undefined) {
          let changed = false;
          const mapNonEmpty = <A, B>(
            items: readonly [A, ...ReadonlyArray<A>],
            fn: (item: A) => B,
          ): readonly [B, ...ReadonlyArray<B>] => [fn(items[0]), ...items.slice(1).map(fn)];
          const rounds = mapNonEmpty(input.workflowParticipation.rounds, (round) => ({
            ...round,
            participants: mapNonEmpty(round.participants, (participant) => {
              if (!participant.targets) return participant;
              return {
                ...participant,
                targets: mapNonEmpty(participant.targets, (target) => {
                  if (target.environmentId !== scope.environmentId) return target;
                  changed = true;
                  const { environmentId: _local, ...rest } = target;
                  return explicitWorkflowTarget(rest);
                }),
              };
            }),
          }));
          if (changed) {
            input = {
              ...input,
              workflowParticipation: { ...input.workflowParticipation, rounds },
            };
          }
        }
        // Refuse before receipt reuse or peer forwarding can turn a restricted request into ordinary work.
        const reviewAssignment =
          typeof input.isolation === "object" ? { handle: input.isolation.handle } : undefined;
        if (reviewAssignment !== undefined) {
          yield* requireRestrictableReview(scope.thread.threadId, input, reviewAssignment);
        }
        const namesProvider =
          input.target?.model !== undefined ||
          input.target?.driverKind !== undefined ||
          input.target?.providerInstanceId !== undefined;
        if (input.auto === true && namesProvider) {
          return yield* failure(
            "invalid_request",
            "Pass auto:true or a target provider or model, not both.",
          );
        }
        const key = yield* requestKey(input.clientRequestId);
        const commandId = stableCommandId({ scope, requestKey: key, operation: "delegate-task" });
        // The local command ID is shared by both routes. Also find remote tasks accepted before it was shared.
        const legacyCommandId = stableCommandId({
          scope,
          requestKey: key,
          operation: "remote-delegate",
        });
        const taskIds = [commandId, legacyCommandId].map((id) =>
          derive.delegatedTaskNode({ commandId: id }),
        );
        const declaredBy = input.workflowParticipation?.declaredBy;
        const parent = yield* threadManagement
          .getThreadRecords(scope.thread.threadId, ["runs", "subagents"], {
            subagentIds: declaredBy ? [...taskIds, declaredBy] : taskIds,
          })
          .pipe(Effect.mapError(threadManagementFailure));
        const [current, legacy] = taskIds.map((id) =>
          parent.subagents.find((task) => task.id === id && task.origin === "app_owned"),
        );
        let original = current ?? legacy;
        if (current !== undefined && legacy !== undefined) {
          // Older versions could accept both routes for one key. Sequence orders commits even at the same clock tick.
          const [sharedSequence, legacySequence] = yield* Effect.all([
            threadManagement.acceptedCommandSequence(commandId),
            threadManagement.acceptedCommandSequence(legacyCommandId),
          ]).pipe(Effect.mapError((error) => failure("orchestration_error", errorMessage(error))));
          if (
            sharedSequence === undefined ||
            legacySequence === undefined ||
            sharedSequence === legacySequence
          ) {
            return yield* failure(
              "orchestration_error",
              "Two delegated tasks share this request key and their acceptance order is unknown.",
            );
          }
          original = sharedSequence < legacySequence ? current : legacy;
        }
        // A participant's declared role is its role, so every review check below reads it.
        if (input.role === undefined && input.workflowParticipation) {
          const declaration =
            input.workflowParticipation.rounds ??
            parent.subagents.find((task) => task.id === declaredBy)?.workflowParticipation?.rounds;
          const role =
            original?.workflowRole ??
            (declaration &&
              workflowParticipant(declaration, input.workflowParticipation.participant)?.role);
          if (role !== undefined) input = { ...input, role };
        }
        const review = yield* reviewRequest(input);
        if (
          input.role === "review" &&
          parent.thread.lineage?.relationshipToParent === "subagent" &&
          parent.thread.lineage.parentThreadId !== null
        ) {
          const isReviewTagged =
            parent.thread.reviewAssignment !== undefined ||
            (parent.thread.tags ?? []).includes("review");
          const grandparent = isReviewTagged
            ? null
            : yield* threadManagement
                .getThreadRecords(parent.thread.lineage.parentThreadId, ["subagents"])
                .pipe(Effect.orElseSucceed(() => null));
          const callerSubagent = grandparent?.subagents.find(
            (candidate) => candidate.childThreadId === parent.thread.id,
          );
          if (isReviewTagged || callerSubagent?.review !== undefined) {
            return yield* failure(
              "invalid_request",
              "A delegated review returns its critique once and cannot recursively delegate another review.",
            );
          }
        }
        if (
          reviewAssignment !== undefined &&
          input.target?.projectId !== undefined &&
          input.target.projectId !== parent.thread.projectId
        ) {
          return yield* failure(
            "restricted_review_unsupported",
            "An assignment-isolated review runs in an empty workspace of this thread's project. Omit target.projectId.",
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
        const parentRootNodeId = parentRun.rootNodeId;
        if (original !== undefined) {
          if (!matchesWorktreeTarget(original)) {
            return yield* failure(
              "invalid_request",
              "This clientRequestId was accepted with a different worktree commit or destination. Use a new clientRequestId.",
            );
          }
          yield* requireAcceptedIsolation({
            accepted:
              original.remoteChild !== undefined
                ? { remote: true }
                : { childThreadId: original.childThreadId },
            requested: reviewAssignment,
          });
          // A task on a linked environment holds the prompt that box resolved, with its own role.
          if (original.remoteChild === undefined && !isSameTaskPrompt(original, input))
            return yield* failure(
              "invalid_request",
              clientRequestIdReusedMessage(input.clientRequestId ?? key, {
                what: "task",
                text: original.prompt,
              }),
            );
        }
        // A retained task without its receipt is still readable, but its creation cannot be safely dispatched again.
        if (
          original !== undefined &&
          (original.remoteChild !== undefined || !(yield* threadManagement.hasReceipt(commandId)))
        ) {
          yield* resolveRuntimeMode(parent.thread.runtimeMode, input.runtimeMode);
          yield* resolveInteractionMode(parent.thread.interactionMode, input.interactionMode);
          return Effect.succeed({
            scope,
            parentRun,
            taskId: original.id,
            existingForScopeKey: false,
          });
        }
        if (
          input.scopeKey !== undefined &&
          original === undefined &&
          !(yield* threadManagement.hasReceipt(commandId))
        ) {
          const { subagents } = yield* threadManagement
            .getThreadRecords(scope.thread.threadId, ["subagents"], {
              subagentScopeKey: input.scopeKey,
            })
            .pipe(Effect.mapError(threadManagementFailure));
          const running = runningTaskForScopeKey(subagents, input.scopeKey);
          if (running !== undefined) {
            const runningAssignment =
              running.remoteChild !== undefined || running.childThreadId === null
                ? undefined
                : (yield* threadManagement
                    .getThreadRecords(running.childThreadId, [])
                    .pipe(Effect.mapError(threadManagementFailure))).thread.reviewAssignment;
            // Handing back work of another kind would let an implementation pass as its own review.
            if (
              (running.review !== undefined) !== (review !== undefined) ||
              !isSameReviewTarget(running.review?.subject, reviewTarget) ||
              !matchesWorktreeTarget(running) ||
              runningAssignment?.handle !== reviewAssignment?.handle
            ) {
              return yield* failure(
                "invalid_request",
                `Task ${running.id} is still running for scopeKey "${input.scopeKey}" with a different role, isolation or review target. Wait for it, or name this different work with another scopeKey.`,
              );
            }
            yield* resolveRuntimeMode(parent.thread.runtimeMode, input.runtimeMode);
            yield* resolveInteractionMode(parent.thread.interactionMode, input.interactionMode);
            return Effect.succeed({
              scope,
              parentRun,
              taskId: running.id,
              existingForScopeKey: true,
            });
          }
        }
        let reviewForDispatch = review;
        let deltaNote = "";
        let reviewedCheckout: OrchestrationV2ReviewSubject | undefined;
        const isRetryOfAcceptedDelegation =
          original !== undefined || (yield* threadManagement.hasReceipt(commandId));
        const membership = input.workflowParticipation;
        // Refused before probes, placement, routing or forwarding, which all act before the commit's own check.
        if (membership && !isRetryOfAcceptedDelegation) {
          const members =
            membership.declaredBy === undefined
              ? []
              : (yield* threadManagement
                  .getThreadRecords(scope.thread.threadId, ["subagents"], {
                    workflowDeclarationId: membership.declaredBy,
                  })
                  .pipe(Effect.mapError(threadManagementFailure))).subagents;
          const refusal = WorkflowRefusal.workflowParticipantRefusal({
            membership,
            rounds:
              membership.rounds ??
              members.find((task) => task.id === membership.declaredBy)?.workflowParticipation
                ?.rounds,
            roster: WorkflowRefusal.acceptedWorkflowRoster(members),
            role: input.role ?? "general",
          });
          if (refusal) return yield* failure("invalid_request", refusal.message);
        }
        const worktreeProjectId = input.target?.projectId ?? parent.thread.projectId;
        const pinnedProject =
          worktreeCommit !== undefined && !isRetryOfAcceptedDelegation && !isRemoteTarget
            ? yield* requireProject(worktreeProjectId)
            : undefined;
        if (pinnedProject !== undefined && worktreeCommit !== undefined) {
          if (
            (yield* threadLaunch.isNonGitProject(pinnedProject.id)) ||
            !(yield* ThreadLaunchService.resolveExactWorktreeCommit(
              gitDriver,
              pinnedProject.workspaceRoot,
              worktreeCommit,
              { fetch: true },
            ))
          ) {
            return yield* failure(
              "worktree_commit_unavailable",
              `Commit ${worktreeCommit} is unavailable in project "${pinnedProject.title}". Push it to a remote configured there or pass the repository's target.projectId. No worktree was created.`,
            );
          }
        }
        // Another project's task runs in a repository this checkout says nothing about.
        const reviewsThisCheckout =
          input.target?.projectId === undefined ||
          input.target.projectId === parent.thread.projectId;
        // Implicit pinned reviews have always run in full, even on an already reviewed commit.
        const implicitPinnedReview = input.isolation === "worktree" && reviewTarget === undefined;
        if (
          review !== undefined &&
          original === undefined &&
          !isRemoteTarget &&
          (reviewsThisCheckout || reviewTarget !== undefined || pinnedProject !== undefined)
        ) {
          const probed = yield* Effect.gen(function* () {
            const cwd =
              reviewTarget?.path ??
              pinnedProject?.workspaceRoot ??
              parent.thread.worktreePath ??
              (yield* requireProject(parent.thread.projectId)).workspaceRoot;
            const git = (args: ReadonlyArray<string>) =>
              gitDriver
                .execute({
                  operation: "OrchestratorMcpService.reviewProbe",
                  cwd,
                  args,
                  timeoutMs: 15_000,
                })
                .pipe(
                  Effect.map((result) => (result.exitCode === 0 ? result.stdout : null)),
                  Effect.orElseSucceed(() => null),
                );
            const watchGit: SupersededHeadGit = (args) =>
              gitDriver
                .execute({
                  operation: "OrchestratorMcpService.reviewWatchCapture",
                  cwd,
                  args,
                  timeoutMs: 15_000,
                })
                .pipe(
                  Effect.map((result) => ({ exitCode: result.exitCode, stdout: result.stdout })),
                  Effect.catchCause(() => Effect.succeed(null)),
                );
            const baseRef = (yield* defaultWorktreeStrategy(gitDriver, cwd).pipe(
              Effect.catchCause(() => Effect.undefined),
            ))?.baseRef;
            const checkout = yield* probeReviewedCheckout(git, baseRef, worktreeCommit);
            if (checkout === undefined) return undefined;
            const identity =
              worktreeCommit !== undefined
                ? undefined
                : yield* captureCheckoutPushWatch(watchGit, {
                    normalizePath: (value) => path.normalize(value),
                    expectedHead: checkout.head,
                  }).pipe(Effect.catchCause(() => Effect.undefined));
            const { head } = checkout;
            // A review of a new part starts fresh, so only a later round of the same part compares.
            const previous =
              implicitPinnedReview || review.newPartReason !== undefined
                ? undefined
                : (yield* threadManagement
                    .getThreadRecords(scope.thread.threadId, ["subagents"])
                    .pipe(Effect.mapError(threadManagementFailure))).subagents
                    .filter(
                      (task) =>
                        task.review?.head !== undefined &&
                        task.status === "completed" &&
                        (reviewTarget === undefined
                          ? task.review.subject?.path === undefined
                          : identity !== undefined &&
                            task.review.worktree === identity.worktree &&
                            (task.review.outcome?.verdict === "approved" ||
                              task.review.outcome?.verdict === "changes_required")),
                    )
                    .toSorted(
                      (a, b) =>
                        (b.review?.part ?? 0) - (a.review?.part ?? 0) ||
                        (b.review?.round ?? 0) - (a.review?.round ?? 0),
                    )[0];
            if (previous?.review?.head === undefined) {
              return { checkout, identity, previous: undefined };
            }
            const reviewed = previous.review.head;
            // A record covers the whole commit, so a change of target HEAD always gets a full review.
            const decision =
              reviewTarget === undefined && baseRef !== undefined
                ? yield* decideReviewCarry({ git, reviewed, head, baseRef })
                : reviewTarget !== undefined && reviewed === head
                  ? ({ kind: "carry", rebased: false } as const)
                  : ({ kind: "full" } as const);
            return {
              checkout,
              identity,
              previous: { task: previous, reviewed, decision },
            };
          }).pipe(Effect.catchCause(() => Effect.undefined));
          if (reviewTarget !== undefined) {
            if (probed === undefined) {
              return yield* failure("invalid_request", "Unable to read HEAD in reviewTarget.path.");
            }
            if (probed.checkout.head !== reviewTarget.head) {
              return yield* failure(
                "invalid_request",
                `reviewTarget.head is ${reviewTarget.head}, but the target checkout is at ${probed.checkout.head}.`,
              );
            }
            if (probed.identity === undefined) {
              return yield* failure(
                "invalid_request",
                "Unable to verify the target checkout at reviewTarget.head.",
              );
            }
            if (input.isolation !== "worktree") {
              const problem = yield* reviewCheckoutProblem(gitDriver, reviewTarget);
              if (problem !== null) return yield* failure("invalid_request", problem);
            }
          }
          if (probed !== undefined) {
            const { checkout, identity, previous } = probed;
            reviewedCheckout = checkout;
            reviewForDispatch = {
              ...review,
              head: checkout.head,
              ...(identity?.worktree === undefined ? {} : { worktree: identity.worktree }),
              ...(identity?.pushWatch === undefined ? {} : { pushWatch: identity.pushWatch }),
            };
            if (previous?.decision.kind === "carry") {
              return yield* reviewUnchangedFailure({
                round: previous.task.review?.round ?? 1,
                reviewed: previous.reviewed,
                head: checkout.head,
                rebased: previous.decision.rebased,
                childThreadId: previous.task.childThreadId,
              });
            }
            if (previous !== undefined) {
              deltaNote = reviewDeltaNote(previous.decision, previous.reviewed, checkout.head);
            }
          }
        }
        const delegateToEnvironment = (environmentId: EnvironmentId) =>
          remoteDelegation
            .delegate(
              scope,
              { thread: parent.thread, runId: parentRun.id, nodeId: parentRootNodeId },
              { ...input, target: { ...input.target, environmentId } },
              { key, commandId },
            )
            .pipe(Effect.map(({ taskId }) => taskId));
        const explicitEnvironmentId =
          original === undefined
            ? PeerForwarding.remoteTarget(scope, input.target?.environmentId)
            : undefined;
        const foreignProjectId =
          explicitEnvironmentId === undefined &&
          original === undefined &&
          input.target?.projectId !== undefined &&
          input.target.projectId !== parent.thread.projectId
            ? input.target.projectId
            : undefined;
        if (foreignProjectId !== undefined && input.isolation !== "worktree") {
          return yield* failure(
            "invalid_request",
            "A local task runs in this thread's project unless it gets its own checkout. Set isolation \"worktree\" to run in a new worktree of target.projectId's repository, omit target.projectId, or pass target.environmentId to run in that environment's project.",
          );
        }
        const isPlanInteractionMode =
          reviewAssignment === undefined &&
          (input.interactionMode === "plan" ||
            ((input.interactionMode === undefined || input.interactionMode === "inherit") &&
              parent.thread.interactionMode === "plan"));
        const nonImplementationRole = isNonImplementationDelegatedRole(input.role)
          ? input.role
          : undefined;
        const needsRepoSlot =
          !isRetryOfAcceptedDelegation &&
          reviewAssignment === undefined &&
          nonImplementationRole === undefined &&
          !isPlanInteractionMode;
        const dispatchDelegation = Effect.fn("OrchestratorMcpService.dispatchDelegation")(
          function* (repoCapBypass: RepoCapBypass | undefined, nonGitWorktree: boolean) {
            if (explicitEnvironmentId !== undefined) {
              return {
                taskId: yield* delegateToEnvironment(explicitEnvironmentId).pipe(
                  Effect.mapError((error) =>
                    isAdmissionRefusal(error)
                      ? new OrchestratorMcpFailure({
                          ...error,
                          message: `The machine named by target.environmentId (${explicitEnvironmentId}) declined the task: ${error.message}`,
                        })
                      : error,
                  ),
                ),
              };
            }
            const providers = yield* loadProviders;
            const cwd =
              foreignProjectId === undefined
                ? yield* parentWorkspaceCwd(parent)
                : (yield* requireProject(foreignProjectId)).workspaceRoot;
            const committedThread = isRetryOfAcceptedDelegation
              ? yield* threadManagement
                  .getThreadShell(derive.delegatedTaskThread({ commandId }))
                  .pipe(Effect.mapError(threadManagementFailure))
              : null;
            if (original === undefined && isRetryOfAcceptedDelegation) {
              // Without the child the accepted isolation is unknown, so only an ordinary retry goes on.
              yield* requireAcceptedIsolation({
                accepted: { childThreadId: committedThread?.id ?? null },
                requested: reviewAssignment,
              });
            }
            const currentSettings = yield* readSettings;
            const roleSelection =
              committedThread === null && input.auto !== true
                ? yield* delegatedTaskRoleSelection(input)
                : undefined;
            if (
              !isRetryOfAcceptedDelegation &&
              foreignProjectId === undefined &&
              reviewAssignment === undefined
            ) {
              yield* requireLiveParentCheckout(parent.thread);
            }
            // The child runs in its own project, so that project's accounts and Auto settings apply.
            const projectId = foreignProjectId ?? parent.thread.projectId;
            // The role's provider and the parent's, its fallback, share the request's one wait.
            const recheckBy = yield* recheckDeadline;
            // A role's or Auto's model replaces the parent's, but must still be advertised after rechecks.
            const resolveDelegateTarget = (
              modelSelection: ModelSelection,
              validateInheritedModel = false,
            ) =>
              resolveTargetRechecking(
                {
                  parent: { thread: { ...parent.thread, projectId, modelSelection } },
                  target: input.target,
                  providers,
                  cwd,
                  heldSelection: parent.thread.modelSelection,
                  skipAgentModeRefusal: isRetryOfAcceptedDelegation,
                  validateInheritedModel,
                  requireOptionCatalog: true,
                  role: input.role,
                  auto: input.auto,
                },
                recheckBy,
              );
            // auto:true, and a review or workflow seat of an Auto parent with no role model, leave the
            // account to the quota router: the parent's own route would ignore the seat's targets.
            const autoPick =
              committedThread !== null
                ? undefined
                : input.auto === true ||
                    (reviewAssignment === undefined &&
                      input.auto === undefined &&
                      (input.role === "review" || input.workflowParticipation !== undefined) &&
                      !roleSelection &&
                      !namesProvider &&
                      (parentRun.autoRoute !== undefined ||
                        parent.thread.autoRouteOwnerRunId !== undefined))
                  ? autoModePick({ settings: currentSettings, accounts: providers, projectId })
                  : undefined;
            const standIn =
              autoPick ??
              (input.auto === false && roleSelection?.quotaAwareAuto ? undefined : roleSelection);
            let prefailoverCrossProviderFrom: ProviderInstanceId | undefined;
            const resolveParentDelegateTarget = Effect.gen(function* () {
              const settings = yield* readSettings;
              const inherited = parent.thread.modelSelection;
              if (
                input.target?.providerInstanceId === undefined &&
                input.target?.driverKind === undefined &&
                reviewAssignment === undefined &&
                !isProviderInstanceBackgroundAllowed(settings, inherited.instanceId)
              ) {
                if (Option.isSome(accountRouting)) {
                  const routed = yield* accountRouting.value.failoverLaunch({
                    selection: {
                      ...pinnedModelSelection(inherited),
                      ...(input.target?.model === undefined ? {} : { model: input.target.model }),
                    },
                    projectId,
                    background: true,
                    discoverMcpSignIns: false,
                    requesterThreadId: parent.thread.id,
                  });
                  if (
                    routed.selection.instanceId !== inherited.instanceId &&
                    isProviderInstanceBackgroundAllowed(settings, routed.selection.instanceId)
                  ) {
                    if (routed.failover?.reason === "usageLimit") {
                      prefailoverCrossProviderFrom = routed.failover.crossProviderFrom;
                    }
                    return yield* resolveDelegateTarget(routed.selection);
                  }
                } else {
                  const inheritedProvider = providers.find(
                    (provider) => provider.instanceId === inherited.instanceId,
                  );
                  if (inheritedProvider !== undefined) {
                    const orchestrationCapableInstanceIds =
                      yield* loadOrchestrationCapableInstanceIds();
                    const ordered = orderProviderInstancesForFailover(
                      settings.providerInstanceFailoverOrder,
                      providers.filter(
                        (candidate) =>
                          !isPayPerUseAccount(candidate) &&
                          candidate.instanceId !== inherited.instanceId &&
                          candidate.driver === inheritedProvider.driver &&
                          isProviderInstanceBackgroundAllowed(settings, candidate.instanceId) &&
                          resolveProjectProviderInstanceEnabled(
                            settings,
                            projectId,
                            candidate.instanceId,
                          ) &&
                          providerConstraints(
                            candidate,
                            orchestrationCapableInstanceIds.has(candidate.instanceId),
                          ).length === 0,
                      ),
                    );
                    const targetModel = input.target?.model ?? inherited.model;
                    for (const candidate of ordered) {
                      const enabledForProject =
                        yield* threadManagement.isProviderInstanceEnabledForProject({
                          projectId,
                          instanceId: candidate.instanceId,
                        });
                      if (!enabledForProject) continue;
                      const model =
                        input.target?.model !== undefined
                          ? resolveSelectableModel(
                              candidate.driver,
                              input.target.model,
                              candidate.models,
                            )
                          : (resolveSelectableModel(
                              candidate.driver,
                              targetModel,
                              candidate.models,
                            ) ?? candidate.models[0]?.slug);
                      if (model !== null && model !== undefined) {
                        return yield* resolveDelegateTarget({
                          instanceId: candidate.instanceId,
                          model,
                        });
                      }
                    }
                  }
                }
              }
              return yield* resolveDelegateTarget(inherited);
            });
            // Assignment isolation binds one native account of a verified driver. The preview refuses
            // before any thread exists; dispatch then routes among those drivers in the admission permit.
            const restrictedQuotaPick = Effect.fn("OrchestratorMcpService.restrictedQuotaPick")(
              function* (selection: ModelSelection) {
                const preview = threadManagement.previewQuotaRoute;
                if (preview === undefined)
                  return yield* failure(
                    "restricted_review_unsupported",
                    "Quota-aware Auto cannot route a restricted review here. Pass target.",
                  );
                const requiredOptions =
                  input.target?.options === undefined
                    ? selection.options
                    : yield* requireOfferedOptions(
                        { ...selection, options: input.target.options },
                        undefined,
                      );
                const route = yield* preview({
                  projectId,
                  workClass: "delegated",
                  role: "review",
                  background: true,
                  requesterThreadId: parent.thread.id,
                  runtimeMode: RESTRICTED_REVIEW_RUNTIME_MODE,
                  ...(requiredOptions === undefined ? {} : { requiredOptions }),
                  ...(input.routing === undefined ? {} : { routingConstraints: input.routing }),
                  accepts: (provider) =>
                    RESTRICTED_REVIEW_DRIVERS.has(provider.driver) &&
                    (!provider.supportedRuntimeModes?.length ||
                      provider.supportedRuntimeModes.includes(RESTRICTED_REVIEW_RUNTIME_MODE)),
                }).pipe(
                  Effect.mapError(() =>
                    failure(
                      "auto_mode_unavailable",
                      "Auto could not verify the destination state. Try again.",
                    ),
                  ),
                );
                if (route.kind !== "ready")
                  return yield* failure(
                    "restricted_review_unsupported",
                    `Assignment isolation needs a Claude account, and Auto has none with room now${requiredOptions?.length ? " that offers the requested options" : ""}. Pass target.providerInstanceId to name one.`,
                  );
                return {
                  modelSelection:
                    requiredOptions === undefined
                      ? selection
                      : { ...selection, options: requiredOptions },
                  supportedRuntimeModes: undefined,
                };
              },
            );
            const resolved =
              committedThread !== null
                ? {
                    modelSelection: committedThread.modelSelection,
                    supportedRuntimeModes: providers.find(
                      (provider) =>
                        provider.instanceId === committedThread.modelSelection.instanceId,
                    )?.supportedRuntimeModes,
                  }
                : standIn?.quotaAwareAuto === true &&
                    input.auto !== false &&
                    reviewAssignment !== undefined
                  ? yield* restrictedQuotaPick(standIn)
                  : standIn?.quotaAwareAuto === true && input.auto !== false
                    ? {
                        modelSelection: {
                          ...standIn,
                          ...(input.target?.options === undefined
                            ? {}
                            : {
                                options:
                                  (yield* requireOfferedOptions(
                                    { ...standIn, options: input.target.options },
                                    undefined,
                                  )) ?? [],
                              }),
                        },
                        supportedRuntimeModes: undefined,
                      }
                    : standIn === undefined
                      ? yield* resolveParentDelegateTarget
                      : yield* resolveDelegateTarget(standIn, true).pipe(
                          // Only a role model that is gone falls back; options it rejects fail as named.
                          Effect.catchIf(
                            (cause) =>
                              cause.code === "provider_unavailable" ||
                              cause.code === "model_unavailable",
                            (cause) =>
                              Effect.logWarning(
                                "orchestrator-mcp.delegated-task-role-model-unavailable",
                                {
                                  role: input.role ?? "general",
                                  instanceId: standIn.instanceId,
                                  cause,
                                },
                              ).pipe(Effect.andThen(resolveParentDelegateTarget)),
                          ),
                        );
            // The evidence binds one native account, so a restricted review never moves to another.
            // A quota-aware one is bound when dispatch commits its route.
            const primaryTarget =
              (input.auto === false || reviewAssignment !== undefined) &&
              committedThread === null &&
              resolved.modelSelection.quotaAwareAuto !== true
                ? { ...resolved, modelSelection: pinnedModelSelection(resolved.modelSelection) }
                : resolved;
            if (
              reviewAssignment !== undefined &&
              primaryTarget.modelSelection.quotaAwareAuto !== true
            ) {
              const driver = providers.find(
                (provider) => provider.instanceId === primaryTarget.modelSelection.instanceId,
              )?.driver;
              if (driver === undefined || !RESTRICTED_REVIEW_DRIVERS.has(driver)) {
                return yield* failure(
                  "restricted_review_unsupported",
                  "Assignment isolation needs a Claude account: only its sessions are verified before inference.",
                );
              }
            }
            const route =
              isRetryOfAcceptedDelegation ||
              input.target !== undefined ||
              reviewAssignment !== undefined ||
              Option.isNone(accountRouting)
                ? null
                : yield* accountRouting.value.failoverLaunch({
                    selection: primaryTarget.modelSelection,
                    projectId,
                    background: true,
                    discoverMcpSignIns: false,
                    requesterThreadId: parent.thread.id,
                  });
            const routeCrossProviderFailoverFrom =
              route?.failover?.reason === "usageLimit"
                ? route.failover.crossProviderFrom
                : undefined;
            const crossProviderFailoverFrom =
              routeCrossProviderFailoverFrom ?? prefailoverCrossProviderFrom;
            const target =
              route !== null && routeCrossProviderFailoverFrom !== undefined
                ? {
                    modelSelection: route.selection,
                    supportedRuntimeModes: providers.find(
                      (provider) => provider.instanceId === route.selection.instanceId,
                    )?.supportedRuntimeModes,
                  }
                : primaryTarget;
            if (!isRetryOfAcceptedDelegation) {
              yield* requireAccountWithRoom(
                {
                  selection: target.modelSelection,
                  projectId,
                  background: true,
                  requesterThreadId: parent.thread.id,
                  ...(input.routing === undefined ? {} : { routingConstraints: input.routing }),
                },
                accountRouting,
              );
            }
            // Memory short here: the child waits its turn in the memory admission queue.
            const waitForMemory =
              !isRetryOfAcceptedDelegation && (yield* memoryAdmission.shortage) !== null;
            const runtimeMode =
              reviewAssignment === undefined
                ? yield* resolveRuntimeMode(parent.thread.runtimeMode, input.runtimeMode, target)
                : RESTRICTED_REVIEW_RUNTIME_MODE;
            const interactionMode =
              reviewAssignment === undefined
                ? yield* resolveInteractionMode(
                    parent.thread.interactionMode,
                    input.interactionMode,
                  )
                : "default";
            let workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined;
            let subject: OrchestrationV2ReviewSubject | undefined =
              reviewTarget !== undefined && reviewedCheckout !== undefined
                ? {
                    ...reviewedCheckout,
                    path: reviewTarget.path,
                    ...(input.isolation === "worktree" ? { pinnedWorktree: true as const } : {}),
                  }
                : undefined;
            if (worktreeCommit !== undefined && !isRetryOfAcceptedDelegation) {
              if (review !== undefined) subject = reviewedCheckout ?? { head: worktreeCommit };
              workspaceStrategy = {
                type: "worktree",
                baseRef: worktreeCommit,
                exactCommit: true,
                startFromOrigin: true,
              };
            } else if (subject !== undefined && input.isolation === "worktree") {
              const project = yield* requireProject(foreignProjectId ?? parent.thread.projectId);
              const resolved = yield* gitDriver
                .resolveCommit({ cwd: project.workspaceRoot, revision: subject.head })
                .pipe(Effect.orElseSucceed(() => undefined));
              if (resolved?.commitSha !== subject.head) {
                return yield* failure(
                  "invalid_request",
                  "The worktree project does not contain reviewTarget.head. Choose its project or use shared isolation.",
                );
              }
              workspaceStrategy = {
                type: "worktree",
                baseRef: subject.head,
                startFromOrigin: false,
              };
            } else if (nonGitWorktree) {
              // A plain project folder has no commit of its own; `HEAD` leaves each repository on its default branch.
              workspaceStrategy = { type: "worktree", baseRef: "HEAD" };
            } else if (input.isolation === "worktree" && !isRetryOfAcceptedDelegation) {
              const project = yield* requireProject(foreignProjectId ?? parent.thread.projectId);
              if (foreignProjectId !== undefined) {
                // The parent's commit means nothing in another repository: start from its default branch.
                workspaceStrategy = yield* defaultWorktreeStrategy(
                  gitDriver,
                  project.workspaceRoot,
                );
              } else {
                // A review keeps the commit it was read at, however the parent moves meanwhile.
                const base =
                  reviewedCheckout === undefined
                    ? yield* gitDriver
                        .resolveCommit({
                          cwd: parent.thread.worktreePath ?? project.workspaceRoot,
                          revision: "HEAD",
                        })
                        .pipe(
                          Effect.mapError(() =>
                            failure(
                              "invalid_request",
                              "Unable to resolve the parent checkout commit.",
                            ),
                          ),
                        )
                    : { commitSha: reviewedCheckout.head };
                // Launch preparation creates the worktree from the project root, so a
                // parent checkout in another repository (such as a Git folder inside
                // Scratch) would hand it a commit it cannot find.
                if (parent.thread.worktreePath !== null) {
                  yield* gitDriver
                    .resolveCommit({ cwd: project.workspaceRoot, revision: base.commitSha })
                    .pipe(
                      Effect.mapError(() =>
                        failure(
                          "invalid_request",
                          `Isolation "worktree" creates the child checkout in project "${project.title}" (${project.workspaceRoot}), which does not contain the parent checkout's commit. Use isolation "shared" to work in the parent's checkout.`,
                        ),
                      ),
                    );
                }
                // Other repositories in the project can only match a branch name, so name the
                // parent's branch when it still points at the parent's commit.
                const branch = parent.thread.branch;
                const branchAtBase =
                  branch !== null &&
                  (yield* gitDriver
                    .resolveCommit({ cwd: project.workspaceRoot, revision: `refs/heads/${branch}` })
                    .pipe(
                      Effect.map((resolved) => resolved.commitSha === base.commitSha),
                      Effect.orElseSucceed(() => false),
                    ));
                const siblingBaseRef = branchAtBase ? branch : base.commitSha;
                subject = reviewedCheckout;
                workspaceStrategy = {
                  type: "worktree",
                  // A branch can move before the checkout is made; the reviewed commit cannot.
                  ...(subject === undefined
                    ? { baseRef: siblingBaseRef }
                    : { baseRef: subject.head, siblingBaseRef }),
                  startFromOrigin: false,
                };
              }
            }
            const parentNodeId = parentRootNodeId;
            const serverNote = (subject === undefined ? "" : reviewRecordNote(subject)) + deltaNote;
            // ThreadManagementService.dispatch is the chokepoint for this command
            // type's own enablement check, using the same command id and its
            // receipt-replay exemption, so no separate assert runs here.
            const workflowParticipation = isRetryOfAcceptedDelegation
              ? original?.workflowParticipation
              : input.workflowParticipation;
            const workflowRole = isRetryOfAcceptedDelegation ? original?.workflowRole : input.role;
            const result = yield* threadManagement
              .dispatch({
                type: "delegated_task.request",
                ...(workflowParticipation ? { workflowParticipation } : {}),
                ...(workflowRole !== undefined || workflowParticipation
                  ? { role: workflowRole ?? "general" }
                  : {}),
                createdBy: "agent",
                creationSource: "mcp",
                commandId,
                parentThreadId: scope.thread.threadId,
                parentRunId: parentRun.id,
                parentNodeId,
                task: taskPrompt(input) + serverNote,
                ...(input.title === undefined ? {} : { title: input.title }),
                modelSelection: target.modelSelection,
                ...(crossProviderFailoverFrom === undefined ? {} : { crossProviderFailoverFrom }),
                ...(input.routing !== undefined && target.modelSelection.quotaAwareAuto === true
                  ? { routingConstraints: input.routing }
                  : {}),
                ...(foreignProjectId === undefined ? {} : { projectId: foreignProjectId }),
                runtimeMode,
                interactionMode,
                ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
                ...(worktreeTarget === undefined ? {} : { worktreeTarget }),
                // Async delegations wake the parent on every child terminal; wait
                // delegations deliver through the blocking tool call until `awaitTask`
                // gives up the wait (timeout, cancelled call) and upgrades the wake.
                completionWake: input.mode === "wait" ? "settled_only" : "always",
                ...(waitForMemory ? { waitForMemory: true as const } : {}),
                ...(reviewForDispatch === undefined ? {} : { review: reviewForDispatch }),
                ...(serverNote === ""
                  ? {}
                  : { reviewEvidence: { ...(subject ? { subject } : {}), serverNote } }),
                ...(reviewAssignment === undefined ? {} : { reviewAssignment }),
                ...(nonImplementationRole === undefined
                  ? {}
                  : { tags: [delegatedRoleTag(nonImplementationRole)] }),
                ...(repoCapBypass === undefined ? {} : { repoCapBypass }),
                ...threadWork(input),
                ...(input.scopeKey === undefined ? {} : { scopeKey: input.scopeKey }),
              })
              .pipe(
                Effect.mapError((error) =>
                  error._tag === "ThreadManagementProviderInstanceDisabledError"
                    ? threadManagementFailure(error)
                    : error._tag === "OrchestratorReviewRoundLimitError"
                      ? reviewRoundLimitFailure(error)
                      : error._tag === "OrchestratorAutoRouteUnavailableError"
                        ? failure("auto_mode_unavailable", error.detail)
                        : failure(
                            "orchestration_error",
                            `Unable to create delegated task: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                          ),
                ),
              );
            const taskEvent = result.storedEvents.find(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.origin === "app_owned" &&
                stored.event.payload.replacedByTaskId === undefined,
            );
            if (taskEvent?.event.type !== "subagent.updated") {
              return yield* failure(
                "orchestration_error",
                "Delegated task command did not produce a task projection.",
              );
            }
            if (!matchesWorktreeTarget(taskEvent.event.payload)) {
              return yield* failure(
                "invalid_request",
                "This clientRequestId was accepted with a different worktree commit or destination. Use a new clientRequestId.",
              );
            }
            const taskId = taskEvent.event.payload.id;
            const childThreadId = taskEvent.event.payload.childThreadId;
            const childRunEvent = result.storedEvents.find(
              (stored) =>
                stored.event.type === "run.created" && stored.event.threadId === childThreadId,
            );
            // The child's preparing run already counts against the repo cap, so its checkout is
            // prepared after the admission reservation ends rather than counted twice meanwhile.
            // A child held for memory is prepared by the workspace.prepare its admission adds;
            // preparing it here too could set up the same checkout twice.
            const prepareChildRun =
              childThreadId !== null &&
              childRunEvent?.event.type === "run.created" &&
              childRunEvent.event.payload.workspacePreparation !== undefined &&
              childRunEvent.event.payload.memoryAdmission === undefined
                ? threadLaunch.prepareRun({
                    commandId,
                    threadId: childThreadId,
                    runId: childRunEvent.event.payload.id,
                  })
                : undefined;
            return { taskId, prepareChildRun };
          },
        );

        // Placed before admission, as launches are, so a full machine here does not refuse work a
        // free peer can run. The peer admits or declines it there; nothing waits on it here.
        // Probes and the branch push run here, before the commit, so a caller can still cancel them.
        const placedEnvironmentId = yield* Effect.gen(function* () {
          if (
            original !== undefined ||
            isRetryOfAcceptedDelegation ||
            reviewTarget !== undefined ||
            worktreeCommit !== undefined ||
            explicitEnvironmentId !== undefined ||
            input.target?.environmentId !== undefined ||
            input.isolation !== "worktree" ||
            Option.isNone(peerForwarding)
          ) {
            return undefined;
          }
          // A person's request may pass this machine's cap; another machine's cap never sees it.
          if (yield* isUserRequestedLaunch(projections, parent.thread, parentRun.id)) {
            return undefined;
          }
          const providers = yield* loadProviders;
          const environmentId = yield* MachinePlacement.resolveAutomaticPlacement({
            scope,
            parentProjectId: parent.thread.projectId,
            parentWorktreePath: parent.thread.worktreePath,
            parentLinkOrigin: parent.thread.linkOrigin,
            inheritedInstanceId: parent.thread.modelSelection.instanceId,
            inheritedParentModel: advertisedSlug(
              providers.find(
                (provider) => provider.instanceId === parent.thread.modelSelection.instanceId,
              ),
              parent.thread.modelSelection.model,
            ),
            inheritedAutoAccount: parent.thread.modelSelection.quotaAwareAuto === true,
            // Its landing chat's unit shares one slot, which it can share only on that chat's machine.
            joinsParentUnit:
              needsRepoSlot && MachinePlacement.isLiveImplementationThread(parent.thread),
            input,
            runtimeMode:
              input.runtimeMode === undefined || input.runtimeMode === "inherit"
                ? parent.thread.runtimeMode
                : input.runtimeMode,
            localCapacity: readCapacity,
            peerLinks,
            peerForwarding: peerForwarding.value,
            projects,
            git: gitDriver,
          });
          return environmentId;
        });
        const placeOnPeer =
          placedEnvironmentId === undefined
            ? Effect.undefined
            : delegateToEnvironment(placedEnvironmentId).pipe(
                // Once the remote request is on record, a local start would replay that record.
                Effect.catchIf(MachinePlacement.refusedBeforeStart, (error) =>
                  threadManagement
                    .hasReceipt(commandId)
                    .pipe(
                      Effect.flatMap((recorded) =>
                        recorded ? Effect.fail(error) : Effect.undefined,
                      ),
                    ),
                ),
              );

        // delegateTask runs this step uninterruptibly: see there.
        return Effect.gen(function* () {
          const placedTaskId = yield* placeOnPeer;
          if (placedTaskId !== undefined) {
            return { scope, parentRun, taskId: placedTaskId, existingForScopeKey: false };
          }
          const nonGitWorktree =
            input.isolation === "worktree" &&
            worktreeCommit === undefined &&
            explicitEnvironmentId === undefined &&
            !isRetryOfAcceptedDelegation &&
            (yield* threadLaunch.isNonGitProject(worktreeProjectId));
          if (
            nonGitWorktree &&
            !(yield* threadLaunch
              .hasTaskFolder(worktreeProjectId)
              .pipe(Effect.mapError((error) => failure("orchestration_error", error.message))))
          ) {
            const project = yield* requireProject(worktreeProjectId);
            return yield* failure(
              "invalid_request",
              `Project "${project.title}" cannot provide a worktree. Pass the repository's target.projectId to delegate_task.`,
            );
          }
          // A child on a named machine takes no seat here: that machine admits or declines it.
          const { taskId, prepareChildRun } =
            !needsRepoSlot || explicitEnvironmentId !== undefined
              ? yield* dispatchDelegation(undefined, nonGitWorktree)
              : input.capExemption !== undefined
                ? yield* RepoConcurrencyAdmission.withRepoConcurrencySlot({
                    admission: repoConcurrencyAdmission,
                    projectId: input.target?.projectId ?? parent.thread.projectId,
                    exempt: true,
                    use: () => dispatchDelegation(input.capExemption, nonGitWorktree),
                  })
                : yield* withRepoSlotOrUserRequest({
                    admission: repoConcurrencyAdmission,
                    projections,
                    projectId: input.target?.projectId ?? parent.thread.projectId,
                    delegatingThreadId: parent.thread.id,
                    // A local shared child of this project works in its parent's checkout; an
                    // isolated one gets a worktree of the project's own repository.
                    ...(foreignProjectId === undefined && input.isolation !== "worktree"
                      ? { checkoutPath: parent.thread.worktreePath }
                      : {}),
                    caller: parent.thread,
                    runId: parentRun.id,
                    use: (bypass) => dispatchDelegation(bypass, nonGitWorktree),
                  });
          if (prepareChildRun !== undefined) yield* prepareChildRun;
          return { scope, parentRun, taskId, existingForScopeKey: false };
        });
      },
    ),
    taskStatus: Effect.fn("OrchestratorMcpService.taskStatus")(function* (callerScope, taskId) {
      const scope = yield* requireThreadScope(callerScope, "task_status");
      return yield* readTask(scope, taskId, false, "task-status");
    }),
    reviewAssignment: Effect.fn("OrchestratorMcpService.reviewAssignment")(
      function* (callerScope, input) {
        yield* requireCapability(callerScope);
        const scope = yield* requireThreadScope(callerScope, "t3_review_assignment");
        if (Option.isNone(reviewAssignments)) {
          return yield* failure(
            "restricted_review_unsupported",
            "Assignment isolation is unavailable in this environment.",
          );
        }
        const owner = scope.thread.threadId;
        if (input.action === "revoke") {
          if (input.handle === undefined || input.material !== undefined) {
            return yield* failure("invalid_request", "revoke takes `handle` and no `material`.");
          }
          const revoked = yield* reviewAssignments.value.revoke({ owner, handle: input.handle });
          return { handle: input.handle, revoked };
        }
        if (input.material === undefined || input.handle !== undefined) {
          return yield* failure(
            "invalid_request",
            "register takes `material` and no `handle`: the server picks the handle.",
          );
        }
        return yield* reviewAssignments.value
          .registerFiles({ owner, material: input.material })
          .pipe(Effect.mapError((error) => failure("invalid_request", error.message)));
      },
    ),
    cancelTask: Effect.fn("OrchestratorMcpService.cancelTask")(function* (callerScope, input) {
      const scope = yield* requireThreadScope(callerScope, "task_cancel");
      const current = yield* readTask(scope, input.taskId);
      if (current.command !== undefined) {
        return yield* cancelCommandTask(scope, input, current);
      }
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
      // Stopping the child also ends the follow-ups sent into it, each recorded as its own task
      // that wakes this thread when it ends; the cancel already answers for all of them.
      const disposeCompletionDelivery = Effect.gen(function* () {
        const { subagents } = yield* threadManagement
          .getThreadRecords(scope.thread.threadId, ["subagents"], {
            omitSettledSubagents: { except: [input.taskId] },
          })
          .pipe(Effect.mapError(threadManagementFailure));
        const tasks = subagents.filter(
          (task) =>
            task.origin === "app_owned" &&
            (task.id === input.taskId || task.childThreadId === childThreadId) &&
            task.completionDelivery?.state !== "disposed",
        );
        yield* Effect.forEach(
          tasks,
          (task) =>
            threadManagement
              .dispatch({
                type: "delegated_task.completion-delivery.dispose",
                commandId: stableCommandId({
                  scope,
                  requestKey: key,
                  operation:
                    task.id === input.taskId
                      ? "cancel-task-completion-delivery"
                      : `cancel-task-completion-delivery:${task.id}`,
                }),
                parentThreadId: scope.thread.threadId,
                taskId: task.id,
              })
              .pipe(
                Effect.mapError((error) =>
                  failure(
                    "orchestration_error",
                    `Unable to dispose delegated task ${input.taskId} completion delivery: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                  ),
                ),
              ),
          { discard: true },
        );
      });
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
          .getThreadRecords(childThreadId, ["runs"])
          .pipe(Effect.mapError(threadManagementFailure));
        for (const run of stopped.runs) {
          if (
            run.status !== "queued" ||
            (run.delegatedTaskId !== input.taskId && run.id !== current.childRunId)
          )
            continue;
          // Stop preserves the queue for Resume. Cancelling a task must also
          // remove that task's queued turn, including a previously held one.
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
        const nullTargetIndex = input.threads.findIndex((request) =>
          Object.is(request.target, null),
        );
        if (nullTargetIndex !== -1) {
          return yield* failure(
            "invalid_request",
            `Thread ${nullTargetIndex + 1}: invalid argument "target": must be an object or omitted, not null. Omit "target" to inherit the parent model or use Auto.`,
          );
        }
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
        const holdsNoSlot = (request: (typeof input.threads)[number]) =>
          passiveIntentOf(request.intent) !== undefined ||
          request.interactionMode === "plan" ||
          ((request.interactionMode === undefined || request.interactionMode === "inherit") &&
            parent.thread.interactionMode === "plan");
        const intentTags = (request: (typeof input.threads)[number]) => {
          const passive = passiveIntentOf(request.intent);
          return passive === undefined ? {} : { tags: [passive] };
        };
        let requestedImplementationCount = 0;
        for (const [index, request] of input.threads.entries()) {
          const itemCommandId = stableCommandId({
            scope,
            requestKey: key,
            operation: "create-thread",
            index,
          });
          if (yield* threadManagement.hasReceipt(itemCommandId)) continue;
          if (!holdsNoSlot(request)) {
            requestedImplementationCount += 1;
          }
        }
        const createBatch = Effect.fn("OrchestratorMcpService.createThreadsBatch")(function* (
          repoCapBypass: RepoCapBypass | undefined,
        ) {
          // Every thread's provider re-check shares the request's one wait.
          const recheckBy = yield* recheckDeadline;
          // Every new thread of the batch shares the parent's checkout, so one look answers them all.
          const requireParentCheckout = yield* Effect.cached(
            requireLiveParentCheckout(parent.thread),
          );
          return yield* Effect.forEach(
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
                if (
                  request.auto === true &&
                  request.target !== undefined &&
                  Object.keys(request.target).some((key) => key !== "options")
                ) {
                  return yield* failure(
                    "invalid_request",
                    `Thread ${index + 1}: pass auto:true or target, not both.`,
                  );
                }
                const isRetryOfAcceptedCreation = yield* threadManagement.hasReceipt(commandId);
                if (!isRetryOfAcceptedCreation) {
                  yield* requireParentCheckout.pipe(
                    Effect.mapError((error) =>
                      failure(error.code, `Thread ${index + 1}: ${error.message}`),
                    ),
                  );
                }
                const committedThread = isRetryOfAcceptedCreation
                  ? yield* threadManagement
                      .getThreadShell(threadId)
                      .pipe(Effect.mapError(threadManagementFailure))
                  : null;
                const autoPick =
                  request.auto === true && committedThread === null
                    ? autoModePick({
                        settings: yield* readSettings,
                        accounts: providers,
                        projectId: parent.thread.projectId,
                      })
                    : undefined;
                // An accepted entry answers from its committed thread: its provider instance may be gone by now.
                const resolved: ResolvedTarget =
                  committedThread !== null
                    ? {
                        modelSelection: committedThread.modelSelection,
                        supportedRuntimeModes: providers.find(
                          (provider) =>
                            provider.instanceId === committedThread.modelSelection.instanceId,
                        )?.supportedRuntimeModes,
                      }
                    : autoPick !== undefined
                      ? {
                          modelSelection: {
                            ...autoPick,
                            ...(request.target?.options === undefined
                              ? {}
                              : {
                                  options:
                                    (yield* requireOfferedOptions(
                                      { ...autoPick, options: request.target.options },
                                      undefined,
                                    )) ?? [],
                                }),
                          },
                          supportedRuntimeModes: undefined,
                        }
                      : yield* resolveTargetRechecking(
                          {
                            parent,
                            target: request.target,
                            providers,
                            cwd,
                            skipAgentModeRefusal: isRetryOfAcceptedCreation,
                          },
                          recheckBy,
                        );
                const target =
                  request.auto === false && committedThread === null
                    ? { ...resolved, modelSelection: pinnedModelSelection(resolved.modelSelection) }
                    : resolved;
                const runtimeMode = yield* resolveRuntimeMode(
                  parent.thread.runtimeMode,
                  request.runtimeMode,
                  target,
                );
                const interactionMode = yield* resolveInteractionMode(
                  parent.thread.interactionMode,
                  request.interactionMode,
                );
                if (target.modelSelection.quotaAwareAuto !== true)
                  yield* assertTargetEnabledForProject(parent, commandId, target);
                if (!isRetryOfAcceptedCreation)
                  yield* requireAccountWithRoom(
                    {
                      selection: target.modelSelection,
                      projectId: parent.thread.projectId,
                      allowFailover: true,
                      background: true,
                      requesterThreadId: parent.thread.id,
                      threadId,
                      runtimeMode,
                      ...(parent.thread.worktreePath === null
                        ? {}
                        : { cwd: parent.thread.worktreePath }),
                    },
                    accountRouting,
                    target.modelSelection.quotaAwareAuto
                      ? threadManagement.previewQuotaRoute
                      : undefined,
                  ).pipe(
                    Effect.mapError((error) =>
                      failure(error.code, `Thread ${index + 1}: ${error.message}`),
                    ),
                  );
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
                    ...(parent.thread.linkOrigin === undefined
                      ? {}
                      : { linkOrigin: parent.thread.linkOrigin }),
                    ...(initialMessage === undefined ? {} : { initialMessage }),
                    ...threadWork({ ...threadWork(input), ...threadWork(request) }, parent.thread),
                    launchedFrom: { threadId: scope.thread.threadId },
                    ...intentTags(request),
                    ...(repoCapBypass === undefined || holdsNoSlot(request)
                      ? {}
                      : { repoCapBypass }),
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
                  const currentParent = (yield* loadThreadRecords(scope.thread.threadId, []))
                    .thread;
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
                          : error._tag === "OrchestratorThreadAboveModeLimitError"
                            ? failure(
                                error.mode === "runtime"
                                  ? "runtime_mode_escalation_denied"
                                  : "interaction_mode_escalation_denied",
                                `Thread ${error.threadId} now runs in ${error.runtimeMode}/${error.interactionMode} mode, above this caller's.`,
                              )
                            : error._tag === "OrchestratorAutoRouteUnavailableError"
                              ? failure(
                                  "auto_mode_unavailable",
                                  `Thread ${index + 1}: ${error.detail}`,
                                )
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
                // A replay reports the run this prompt started, not a later one on the thread.
                const run =
                  initialMessage === undefined
                    ? undefined
                    : projection.runs.find(
                        (candidate) => candidate.userMessageId === initialMessage.messageId,
                      );
                // Routing may move a fresh run to another account, so a started thread reports its run's.
                const runsOn = run?.modelSelection ?? projection.thread.modelSelection;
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
                  providerInstanceId: runsOn.instanceId,
                  model: runsOn.model,
                } satisfies OrchestratorMcpCreatedThread;
              }),
            { concurrency: 1 },
          );
        });
        const created =
          requestedImplementationCount === 0
            ? yield* createBatch(input.capExemption)
            : input.capExemption !== undefined
              ? yield* RepoConcurrencyAdmission.withRepoConcurrencySlot({
                  admission: repoConcurrencyAdmission,
                  projectId: parent.thread.projectId,
                  requestedCount: requestedImplementationCount,
                  exempt: true,
                  use: () => createBatch(input.capExemption),
                })
              : yield* withRepoSlotOrUserRequest({
                  admission: repoConcurrencyAdmission,
                  projections,
                  projectId: parent.thread.projectId,
                  requestedCount: requestedImplementationCount,
                  // The new threads share the parent's checkout, so its repository is the one checked.
                  checkoutPath: parent.thread.worktreePath,
                  caller: parent.thread,
                  runId: parentRun.id,
                  use: createBatch,
                });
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
      const projectThreads = yield* threadManagement
        .listProjectThreads({
          projectId: projectId ?? undefined,
          includeSubagents: input.includeSubagents !== false,
          location: input.archived === true ? "archive" : "active",
        })
        .pipe(Effect.mapError(listFailure));
      // An empty list is no filter: clients that fill every optional field send `[]`.
      const statuses =
        input.statuses === undefined || input.statuses.length === 0
          ? null
          : new Set(input.statuses);
      const nowMs = yield* Clock.currentTimeMillis;
      const titleContains = input.titleContains?.toLocaleLowerCase();
      // A live status needs a source the index's mayBeLive covers, so a live-only filter
      // skips building shells for every thread that cannot match.
      const mayBeLiveIds =
        statuses !== null &&
        [...statuses].every((status) => LIVE_LISTED_THREAD_STATUSES.has(status))
          ? new Set(
              (yield* threadManagement
                .listActiveShellIndex()
                .pipe(Effect.mapError(listFailure))).flatMap((entry) =>
                entry.mayBeLive ? [entry.id] : [],
              ),
            )
          : null;
      const candidates = projectThreads
        .filter((thread) => mayBeLiveIds === null || mayBeLiveIds.has(thread.id))
        .filter(
          (thread) =>
            input.settled === undefined || threadSettlement(thread).settled === input.settled,
        )
        .filter(
          (thread) =>
            titleContains === undefined || thread.title.toLocaleLowerCase().includes(titleContains),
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
          .filter((thread) => statuses === null || statuses.has(listedThreadStatus(thread)))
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
        threads: page.map((shell) =>
          listItemFromShell(scope, shell, nowMs, {
            full: input.fields === "full",
            withProject: input.allProjects === true,
          }),
        ),
        nextCursor,
        total,
      } satisfies OrchestratorMcpThreadListResult;
    }),
    readThread: Effect.fn("OrchestratorMcpService.readThread")(function* (scope, input) {
      const runLimit = input.runLimit ?? DEFAULT_THREAD_RUN_LIMIT;
      const { parent, target, shell, runCount } = yield* loadReadableThread(
        scope,
        input.threadId,
        runLimit,
      );
      const reader =
        parent !== undefined && scope.thread !== undefined
          ? taskResultReader(scope.thread, parent)
          : undefined;
      const view = input.view ?? "messages";
      const limit = input.limit ?? DEFAULT_THREAD_READ_LIMIT;
      const maxChars = input.maxCharsPerItem ?? DEFAULT_THREAD_ITEM_MAX_CHARS;
      const newestFirst = input.beforePosition !== undefined || input.afterPosition === undefined;
      const timeline = yield* threadManagement
        .getTimelinePage(input.threadId, {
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
      const thread = threadDetail(
        scope,
        target,
        runCount,
        timeline.totalItems,
        shell,
        yield* Clock.currentTimeMillis,
        input.afterPosition === undefined &&
          input.itemId === undefined &&
          (input.beforePosition === undefined || input.beforePosition >= timeline.totalItems),
      );
      const includeRuns =
        input.runLimit !== undefined ||
        (input.afterPosition === undefined &&
          input.beforePosition === undefined &&
          input.itemId === undefined);
      const recentRuns = target.runs
        .toSorted((left, right) => right.ordinal - left.ordinal)
        .slice(0, runLimit)
        .map((run) => threadRun(target, run));
      const { items, start } = timelineItemsWithinBudget(
        { thread, recentRuns, nextPosition: null, hasMore: false, earlierPosition: null },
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
      if (
        parent !== undefined &&
        scope.thread !== undefined &&
        reader !== undefined &&
        tasks.length > 0 &&
        !readPastEnd
      ) {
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
            const threadScope = scope as McpThreadInvocationScope;
            yield* observeTaskResult(threadScope, task, parent, reader, "full-thread-read");
          }
        }
      }
      return {
        thread,
        ...(includeRuns ? { recentRuns } : {}),
        items,
        nextPosition: items.at(-1)?.position ?? null,
        hasMore: timeline.hasMore || (!newestFirst && items.length < timeline.items.length),
        earlierPosition: timeline.hasEarlier || start > 0 ? (items[0]?.position ?? null) : null,
      } satisfies OrchestratorMcpThreadReadResult;
    }),
    sendToThread: Effect.fn("OrchestratorMcpService.sendToThread")(function* (scope, input) {
      const { parent, limits, target } = yield* loadScopedThread(scope, input.threadId, ["runs"]);
      yield* assertLiveCallerForOtherThread(scope, parent, target);
      yield* assertTargetWithinLimits(limits, target.thread);

      const mode = ThreadManagementService.normalizeSendMode({
        mode: input.mode ?? "auto",
        freshContext: input.freshContext,
        outputSchema: input.outputSchema,
      });
      const key = yield* requestKey(input.clientRequestId);
      const messageId = stableOperationMessageId({
        scope,
        requestKey: key,
        operation: "thread-send",
      });
      const commandId = stableCommandId({
        scope,
        requestKey: key,
        operation: "thread-send",
      });
      const earlierMessage = (yield* threadManagement.hasReceipt(commandId))
        ? (yield* threadManagement
            .getMessagesById(input.threadId, [messageId])
            .pipe(Effect.mapError(threadManagementFailure))).get(messageId)
        : undefined;
      if (earlierMessage !== undefined && earlierMessage.text !== input.message)
        return yield* failure(
          "invalid_request",
          clientRequestIdReusedMessage(key, { what: "message", text: earlierMessage.text }),
        );
      const wakeInput = {
        target,
        senderThreadId: parent?.thread.id,
        linkedCaller: scope.client?.linked === true,
        mode,
      };
      const mayWakeImplementationThread =
        Option.isSome(repoConcurrencyAdmission) &&
        RepoConcurrencyAdmission.mayWakeImplementationThread(wakeInput) &&
        !(yield* threadManagement.hasReceipt(commandId));
      const wakesIdleImplementationThread =
        mayWakeImplementationThread &&
        RepoConcurrencyAdmission.wakesIdleImplementationThread(wakeInput);
      const send = (holdForRepoCap: boolean, options?: { readonly requireActive?: boolean }) =>
        threadManagement.sendToThread({
          projectId: target.thread.projectId,
          commandId,
          threadId: input.threadId,
          ...(parent === undefined
            ? { demandId: demandWithoutCaller(scope, "thread-send", input.threadId, messageId) }
            : { senderThreadId: parent.thread.id }),
          // A linked environment's agent has no thread here; the link names it.
          ...(parent === undefined && scope.client?.senderThread !== undefined
            ? { linkedSender: scope.client.senderThread }
            : {}),
          messageId,
          text: input.message,
          attachments: [],
          mode,
          // Chat Doctor cannot use native continuation for interrupted or block-page runs.
          ...(/^chat-doctor-.+-(?:resume|silent)-[a-f0-9]{64}$/.test(key)
            ? { agentRecovery: true as const }
            : {}),
          ...(input.continuationOfRunId === undefined
            ? {}
            : { manualContinuationOfRunId: input.continuationOfRunId }),
          ...(input.freshContext ? { freshContext: true } : {}),
          ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
          ...(holdForRepoCap ? { holdForRepoCap: true } : {}),
          ...(options?.requireActive === true ? { requireActiveRunForRepoCap: true } : {}),
          createdBy: "agent",
          creationSource: "mcp",
        });
      // A wake at a full cap is queued held for the repo-cap queue, never refused: a refused send
      // is a handoff its sender drops.
      const sent = yield* RepoConcurrencyAdmission.withRepoSlotOrHold({
        admission: repoConcurrencyAdmission,
        wakesIdleThread: wakesIdleImplementationThread,
        retryAdmissionIfBecameIdle: mayWakeImplementationThread,
        projectId: target.thread.projectId,
        wakeThreadId: target.thread.id,
        senderThreadId: parent?.thread.id,
        linkedSender: parent === undefined ? scope.client?.senderThread : undefined,
        use: send,
        isAdmissionRequiredError: (error) =>
          error._tag === "OrchestratorRepoCapAdmissionRequiredError",
      }).pipe(
        Effect.mapError((error) =>
          isThreadManagementError(error)
            ? threadManagementFailure(error)
            : error._tag === "OrchestratorAutoRouteUnavailableError"
              ? failure("auto_mode_unavailable", error.detail)
              : failure(
                  "orchestration_error",
                  `Unable to send to thread ${input.threadId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                ),
        ),
      );
      const result = sent.value;
      const queuedReason = RepoConcurrencyAdmission.repoCapQueuedReason(result.run, sent);
      return {
        threadId: input.threadId,
        link: threadLinkFor(scope, input.threadId, target.thread.title),
        messageId,
        runId: result.run.id,
        ...(result.run.delegatedTaskId === undefined ? {} : { taskId: result.run.delegatedTaskId }),
        status: result.run.status,
        delivery: result.delivery,
        ...(queuedReason === undefined ? {} : { queuedReason }),
      } satisfies OrchestratorMcpThreadSendResult;
    }),
    waitForThread: Effect.fn("OrchestratorMcpService.waitForThread")(function* (scope, input) {
      const { parent, target } = yield* loadScopedThread(scope, input.threadId, []);
      const result = yield* threadManagement
        .waitForThread({
          projectId: target.thread.projectId,
          threadId: input.threadId,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          timeoutMs: Math.min(
            MAX_WAIT_TIMEOUT_MS,
            Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
          ),
          ...(input.untilDelegatedWorkSettled === true ? { untilDelegatedWorkSettled: true } : {}),
          ...(input.untilOutput === true ? { untilOutput: true } : {}),
        })
        .pipe(Effect.mapError(threadManagementFailure));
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
      const answered = result.resultRun ?? result.run;
      const openingTurn =
        result.timedOut ||
        answered?.status !== "completed" ||
        answered.outputSchema === undefined ||
        target.thread.delegatedFrom == null
          ? undefined
          : yield* openingTurnHere(input.threadId, answered);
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
        ...(openingTurn === undefined ? {} : { openingTurn }),
      } satisfies OrchestratorMcpThreadWaitResult;
    }),
    interruptThread: Effect.fn("OrchestratorMcpService.interruptThread")(function* (scope, input) {
      const { parent, limits, target } = yield* loadScopedThread(scope, input.threadId, ["runs"]);
      yield* assertLiveCallerForOtherThread(scope, parent, target);
      yield* assertTargetWithinLimits(limits, target.thread);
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
        const stopped = yield* threadManagement
          .dispatch({
            type: "thread.stop",
            commandId,
            threadId: input.threadId,
            reason,
          })
          .pipe(Effect.catch(stopFailed));
        // A retry with the same clientRequestId repeats only the stops that failed.
        yield* threadManagement
          .stopDelegatedTasks({ threadId: input.threadId, commandId, reason })
          .pipe(Effect.catch(stopFailed));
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
  };

  // Two delegations naming the same work must not both miss each other's task. Only admission
  // holds the gate: a wait inside it would stall the second call until the first task ended.
  const scopedDelegationGate = makeKeyedGate();
  const { admitDelegation, ...methods } = service;

  const gitForWatch =
    (cwd: string, operation: string): SupersededHeadGit =>
    (args) =>
      gitDriver
        .execute({
          operation,
          cwd,
          args,
          timeoutMs: 15_000,
        })
        .pipe(
          Effect.map((result) => ({ exitCode: result.exitCode, stdout: result.stdout })),
          Effect.catchCause(() => Effect.succeed(null)),
        );

  /** A review of a strictly newer descendant HEAD stops the same part's reviews still running on an older ancestor. */
  const cancelSupersededReviews = Effect.fn("OrchestratorMcpService.cancelSupersededReviews")(
    function* (scope: McpThreadInvocationScope, taskId: NodeId) {
      const { subagents } = yield* threadManagement
        .getThreadRecords(scope.thread.threadId, ["subagents"], {
          omitSettledSubagents: { except: [taskId] },
        })
        .pipe(Effect.mapError(threadManagementFailure));
      const fresh = subagents.find((task) => task.id === taskId);
      if (fresh?.review?.head === undefined) return;
      const candidates = supersededReviews(subagents, fresh);
      if (candidates.length === 0) return;
      const newHead = fresh.review.head;
      let cwd = fresh.review.worktree ?? fresh.review.pushWatch?.worktree;
      if (cwd === undefined) {
        const shell = yield* threadManagement
          .getThreadShell(scope.thread.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (shell !== null) {
          cwd =
            shell.worktreePath ??
            Option.getOrUndefined(
              yield* projects.getById(shell.projectId).pipe(Effect.orElseSucceed(Option.none)),
            )?.workspaceRoot;
        }
      }
      if (cwd === undefined) return;
      const git = gitForWatch(cwd, "OrchestratorMcpService.supersededReviewCheck");
      const ancestorCache = new Map<string, boolean>();
      const staleToCancel: Array<(typeof candidates)[number]> = [];
      for (const stale of candidates) {
        const oldHead = stale.review.head;
        let supersedes = ancestorCache.get(oldHead);
        if (supersedes === undefined) {
          supersedes = yield* isStrictAncestor(git, oldHead, newHead);
          ancestorCache.set(oldHead, supersedes);
        }
        if (supersedes) staleToCancel.push(stale);
      }
      yield* Effect.forEach(
        staleToCancel,
        (stale) =>
          Effect.logInfo("orchestrator-mcp.superseded-review-cancelled", {
            taskId: stale.id,
            supersededBy: taskId,
            oldHead: stale.review.head,
            newHead,
          }).pipe(
            Effect.andThen(
              methods.cancelTask(scope, {
                taskId: stale.id,
                reason: supersededHeadReason({
                  kind: "review",
                  oldHead: stale.review.head,
                  newHead,
                  supersededBy: taskId,
                }),
              }),
            ),
            Effect.ignore({ log: true }),
          ),
        { discard: true },
      );
    },
  );

  // Reviews whose cancel for a push is under way, so a slow stop is not asked for again.
  const pushCancelling = new Set<NodeId>();

  /** Stops a review's child as its Stop does, and the queued turn that would start it later. */
  const stopPushedPastReview = Effect.fn("OrchestratorMcpService.stopPushedPastReview")(function* (
    task: ProjectionStore.ActiveReviewTask,
    reason: string,
  ) {
    // One id per task, so a stop asked for again after a restart is recorded once.
    const commandId = CommandId.make(`superseded-head:${task.taskId}`);
    yield* threadManagement.cancelDelegatedTask({
      parentThreadId: task.parentThreadId,
      taskId: task.taskId,
      command: {
        type: "thread.stop",
        commandId,
        threadId: task.childThreadId,
        stopDelegatedTasks: false,
        reason,
      },
      stopDescendants: (remoteDispatch) =>
        threadManagement.stopDelegatedTasks({
          threadId: task.childThreadId,
          commandId,
          reason,
          remoteDispatch,
        }),
    });
    const { runs } = yield* threadManagement.getThreadRecords(task.childThreadId, ["runs"]);
    yield* Effect.forEach(
      runs.filter((run) => run.status === "queued" && run.delegatedTaskId === task.taskId),
      (run) =>
        threadManagement.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`superseded-head:${task.taskId}:${run.id}`),
          threadId: task.childThreadId,
          runId: run.id,
        }),
      { discard: true },
    );
  });

  /**
   * A review still at work on a HEAD whose exact push-tracking ref subsequently advanced past its
   * persisted baseline judges a commit nobody lands, and holds a reviewer meanwhile; it is stopped
   * even when no newer review starts. Uses the checkout, branch, tracking ref and baseline tip
   * saved with the review at start (never re-reading mutable parent thread state).
   */
  const cancelPushedPastReviews = Effect.gen(function* () {
    const active = (yield* threadManagement.listActiveReviewTasks()).filter(
      (task) => !pushCancelling.has(task.taskId),
    );
    const groups = new Map<
      string,
      {
        readonly pushWatch: PushWatch;
        readonly head: string;
        readonly tasks: Array<ProjectionStore.ActiveReviewTask>;
      }
    >();
    for (const task of active) {
      const { pushWatch, head } = task;
      const key = `${pushWatch.worktree}\0${pushWatch.trackingRef}\0${pushWatch.baselineTip ?? ""}\0${head}`;
      const group = groups.get(key) ?? { pushWatch, head, tasks: [] };
      group.tasks.push(task);
      groups.set(key, group);
    }
    yield* Effect.forEach(
      groups.values(),
      ({ pushWatch, head, tasks }) =>
        Effect.gen(function* () {
          const git = gitForWatch(pushWatch.worktree, "OrchestratorMcpService.pushedPastReview");
          const tip = yield* pushedPast(git, {
            head,
            trackingRef: pushWatch.trackingRef,
            baselineTip: pushWatch.baselineTip,
          });
          if (tip === undefined) return;
          for (const task of tasks) {
            if (pushCancelling.has(task.taskId)) continue;
            pushCancelling.add(task.taskId);
            yield* Effect.logInfo("orchestrator-mcp.pushed-past-review-cancelled", {
              taskId: task.taskId,
              branch: pushWatch.branch,
              trackingRef: pushWatch.trackingRef,
              oldHead: head,
              newHead: tip,
            });
            yield* stopPushedPastReview(
              task,
              supersededHeadReason({
                kind: "review",
                oldHead: head,
                newHead: tip,
                pushedRef: pushWatch.trackingRef,
              }),
            ).pipe(
              Effect.ignoreCause({ log: true }),
              Effect.ensuring(Effect.sync(() => pushCancelling.delete(task.taskId))),
            );
          }
        }),
      { concurrency: 4, discard: true },
    );
  });
  yield* Effect.forkScoped(
    cancelPushedPastReviews.pipe(
      Effect.ignoreCause({ log: true }),
      Effect.delay(PUSH_POLL_INTERVAL),
      Effect.forever,
    ),
  );

  return OrchestratorMcpService.of({
    ...methods,
    delegateTask: Effect.fn("OrchestratorMcpService.delegateTask")(function* (callerScope, input) {
      // The command commits the child's preparing run, which only this call prepares, so a caller
      // that goes away must not stop it in between or before awaitTask registers its wake-policy
      // upgrade on interrupt. The checks before the commit stay interruptible.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const admission = restore(admitDelegation(callerScope, input)).pipe(
            Effect.flatMap((commit) =>
              commit.pipe(Effect.withSpan("OrchestratorMcpService.commitDelegation")),
            ),
          );
          // Only the gate wait and admission's pre-commit checks answer to the caller going away;
          // the gate keeps the caller's mask once held, so the commit it returns runs
          // uninterruptibly.
          const admitted = yield* input.scopeKey === undefined || callerScope.thread === undefined
            ? admission
            : scopedDelegationGate(
                `${callerScope.thread.threadId}\0${input.scopeKey}`,
                admission,
                restore,
              );
          // A workflow participant may be a review through its declared role alone.
          if (
            !admitted.existingForScopeKey &&
            (input.role === "review" || input.workflowParticipation !== undefined)
          ) {
            yield* cancelSupersededReviews(admitted.scope, admitted.taskId).pipe(
              Effect.ignore({ log: true }),
            );
          }
          // A blocking wait registers its wake upgrade only inside awaitTask, so it must not be
          // interrupted by an earlier wait; its refusal is read from the settled result.
          if (input.mode !== "wait") {
            yield* refuseLaunchOptions(
              admitted.scope,
              admitted.taskId,
              admitted.parentRun,
              restore,
            );
          }
          const result = yield* input.mode === "wait"
            ? awaitTask(
                admitted.scope,
                admitted.taskId,
                admitted.parentRun,
                input.timeoutMs,
                restore,
              )
            : restore(readTask(admitted.scope, admitted.taskId, false, admitted.parentRun));
          if (input.mode === "wait") {
            const refused = yield* launchRefusalOf(result);
            if (Option.isSome(refused)) return yield* refused.value;
          }
          return admitted.existingForScopeKey
            ? { ...result, existingForScopeKey: true as const }
            : result;
        }),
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
  | FileSystem.FileSystem
  | Path.Path
  | ProviderRegistry.ProviderRegistry
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ScheduledTaskService.ScheduledTaskService
  | ProjectService.ProjectService
  | SecretRequests.SecretRequests
  | ServerSettings.ServerSettingsService
  | RemoteDelegation.RemoteDelegation
  | CommandRunner.CommandRunner
  | PeerLinks.PeerLinks
  | MemoryAdmission.MemoryAdmission
> = Layer.effect(OrchestratorMcpService, make);
