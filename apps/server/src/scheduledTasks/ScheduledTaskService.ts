import {
  AuthTerminalOperateScope,
  CommandId,
  EnvironmentAuthorizationError,
  MessageId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ProjectId,
  ScheduledTask,
  ScheduledTaskError,
  ScheduledTaskId,
  ThreadId,
  ScheduledTaskWebhookDeliveryId,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskDeleteResult,
  type ScheduledTaskGetWebhookDeliveryInput,
  type ScheduledTaskGetWebhookDeliveryResult,
  type ScheduledTaskListWebhookDeliveriesInput,
  type ScheduledTaskListWebhookDeliveriesResult,
  type ScheduledTaskRotateWebhookTokenInput,
  type ScheduledTaskWebhookDeliveryOutcome,
  type ScheduledTaskWebhookFilter,
  type ScheduledTaskListResult,
  type ScheduledTaskMutationResult,
  type ScheduledTaskRunNowInput,
  type ScheduledTaskRunNowResult,
  type ScheduledTaskSetEnabledInput,
  type ScheduledTaskThreadMode,
  type ScheduledTaskUpsertInput,
  managedPolicyDeniedMessage,
  scheduledTaskThreadMode,
  managedRuntimeModeDenial,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Exit from "effect/Exit";
import * as Duration from "effect/Duration";
import * as FileSystem from "effect/FileSystem";
import * as Metric from "effect/Metric";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { rpcAuthorizationError } from "../auth/RpcAuthorization.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  OrchestratorDispatchError,
  OrchestratorThreadMovedError,
} from "../orchestration-v2/Orchestrator.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  currentFixedTimeSlot,
  isMissedFixedTimeRun,
  isSameSchedule,
  nextScheduledRunAt,
} from "./Schedule.ts";
import { formatPromptWithGateOutput, runGateScript } from "./gateScript.ts";
import {
  redactHeaders,
  redactQuery,
  renderWebhookPrompt,
  type WebhookRequest,
} from "./webhookTemplate.ts";
import {
  acceptWebhookDedupe,
  acceptImmediateWebhookDedupe,
  releaseWebhookReplay,
  decodePendingTask,
  encodePendingTask,
  decodePendingRequest,
  dedupeError,
} from "./webhookDedupe.ts";
import { describeFailedWebhookFilter, findFailedWebhookFilter } from "./webhookFilter.ts";
import { constantTimeEquals, verifyWebhookSignature } from "./webhookVerification.ts";
import { withLocalTracing } from "@t3tools/shared/relayTracing";
import { routineSpan } from "@t3tools/shared/observability";

export const WEBHOOK_ROUTE_PREFIX = "/api/hooks";

/** The task a create carrying this idempotency key writes, and rewrites when the key is replayed. */
export const scheduledTaskIdForCommand = (commandId: CommandId) =>
  ScheduledTaskId.make(`scheduled-task:${commandId}`);
const directRunFireKey = (taskId: ScheduledTaskId, startedAt: DateTime.DateTime, trigger: string) =>
  `${taskId}:${DateTime.toEpochMillis(startedAt)}:${trigger}`;
const isScheduledTaskError = Schema.is(ScheduledTaskError);
const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isOrchestratorDispatchError = Schema.is(OrchestratorDispatchError);
const isThreadLaunchError = Schema.is(ThreadLaunchService.ThreadLaunchError);
const isOrchestratorThreadMovedError = Schema.is(OrchestratorThreadMovedError);
const PROMPT_TOO_LONG = "The filled-in prompt is too long.";
const WEBHOOK_DELIVERY_RETENTION = 50;
const WEBHOOK_DEDUPE_DELIVERY_RETENTION = 20;
const WEBHOOK_FILTERED_DELIVERY_RETENTION = 20;
const WEBHOOK_DEDUPE_LOG_PER_MINUTE = 10;
const WEBHOOK_FILTERED_LOG_PER_MINUTE = 10;
const WEBHOOK_DELIVERY_LOG_BODY_LIMIT = 64 * 1024;
const WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT = 64 * 1024;
const loggedWebhookPrompt = (prompt: string) =>
  prompt.slice(
    0,
    splitsSurrogatePair(prompt, WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT)
      ? WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT - 1
      : WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT,
  );
const WEBHOOK_MAX_QUEUED_PER_TASK = 20;
const DUE_TASK_CONCURRENCY = 8;
// Enforce the relay's per-task/minute limit here too; tunnel hostnames are public.
const WEBHOOK_RATE_LIMIT_PER_MINUTE = 60;
const LEGACY_DELIVERY_OUTCOMES: ReadonlySet<string> = new Set([
  "accepted",
  "dispatch_failed",
  "rejected_signature",
  "disabled",
  "rate_limited",
  "expired",
]);

interface WebhookOrigin {
  readonly relayHookBaseUrl: string | null;
}

const ENDPOINT_KEY = /^[0-9a-f]{16}$/;

export function relayHookBaseUrl(input: {
  readonly relayUrl: string;
  readonly tunnelName: string | undefined;
}): string | null {
  const endpointKey = input.tunnelName?.split("-").at(-1);
  const relayUrl = input.relayUrl.replace(/\/+$/, "");
  if (relayUrl === "" || endpointKey === undefined || !ENDPOINT_KEY.test(endpointKey)) {
    return null;
  }
  return `${relayUrl}/v1/hooks/${endpointKey}`;
}

export class ScheduledTaskWebhookOrigin extends Context.Reference<Effect.Effect<WebhookOrigin>>(
  "t3/scheduledTasks/ScheduledTaskWebhookOrigin",
  {
    defaultValue: () => Effect.succeed({ relayHookBaseUrl: null }),
  },
) {}

class WebhookDeliverySkipped extends Schema.TaggedError<WebhookDeliverySkipped>()(
  "WebhookDeliverySkipped",
  { reason: Schema.String },
) {}

class StaleGateTaskError extends Schema.TaggedError<StaleGateTaskError>()("StaleGateTaskError", {
  reason: Schema.String,
}) {}

const isStaleGateTaskError = Schema.is(StaleGateTaskError);

function gateConfigMatches(before: ScheduledTask, after: ScheduledTask): boolean {
  return (
    after.createdAt === before.createdAt &&
    after.updatedAt === before.updatedAt &&
    after.enabled === before.enabled &&
    (after.gateScript ?? null) === (before.gateScript ?? null) &&
    (after.gateTimeoutSeconds ?? null) === (before.gateTimeoutSeconds ?? null) &&
    after.prompt === before.prompt &&
    after.title === before.title &&
    after.projectId === before.projectId &&
    after.threadId === before.threadId &&
    scheduledTaskThreadMode(after) === scheduledTaskThreadMode(before) &&
    after.runtimeMode === before.runtimeMode &&
    after.interactionMode === before.interactionMode &&
    isSameSchedule(before.schedule, after.schedule) &&
    JSON.stringify(after.workspaceStrategy) === JSON.stringify(before.workspaceStrategy) &&
    JSON.stringify(after.modelSelection) === JSON.stringify(before.modelSelection)
  );
}

interface RateWindow {
  readonly accepted: ReadonlyArray<{ readonly at: number }>;
  readonly rejectedLogged: boolean;
}

export interface WebhookTriggerRequest extends WebhookRequest {
  readonly hookId: string;
  readonly token: string;
  readonly body: Uint8Array;
  readonly relayDeliveryId?: string;
  readonly receivedAt?: string;
}

export type WebhookDeliveryOutcome =
  | "accepted"
  | "duplicate"
  | "coalesced"
  | "prompt_too_long"
  | "queue_full"
  | "rate_limited"
  | "disabled"
  | "rejected_signature"
  | "expired"
  | "filtered"
  | "not_found"
  | "blocked_by_policy"
  | "error";

export type WebhookTriggerResult =
  | {
      readonly _tag: "accepted";
      readonly deliveryId: ScheduledTaskWebhookDeliveryId;
      readonly outcome: "accepted" | "duplicate" | "coalesced" | "prompt_too_long" | "filtered";
    }
  | { readonly _tag: "not_found" }
  | { readonly _tag: "rejected_signature" }
  | { readonly _tag: "disabled" }
  | { readonly _tag: "blocked_by_policy" }
  | {
      readonly _tag: "rate_limited";
      readonly outcome: "rate_limited" | "queue_full";
    }
  | { readonly _tag: "expired" };

const webhookFilters = (filters: ReadonlyArray<ScheduledTaskWebhookFilter> | undefined) =>
  filters?.length ? { filters } : {};

const decodeTask = Schema.decodeUnknownEffect(ScheduledTask);
const decodeTaskId = Schema.decodeUnknownOption(ScheduledTaskId);
const decodeScheduleJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.schedule),
);
const decodeWorkspaceStrategyJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.workspaceStrategy),
);
const decodeModelSelectionJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.modelSelection),
);
const HeadersJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const MissingFieldsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const RecordedGateOutcomeSchema = Schema.Struct({
  script: Schema.String,
  outcome: Schema.Literals(["triggered", "failed"]),
  outputPreview: Schema.NullOr(Schema.String),
  stateUpdated: Schema.Boolean,
  nextStateJson: Schema.NullOr(Schema.String),
  expectedGateGeneration: Schema.Number,
});
type RecordedGateOutcome = typeof RecordedGateOutcomeSchema.Type;
const RecordedGateOutcomeJson = Schema.fromJsonString(RecordedGateOutcomeSchema);
const encodeRecordedGateOutcome = Schema.encodeSync(RecordedGateOutcomeJson);
const decodeRecordedGateOutcome = Schema.decodeUnknownEffect(RecordedGateOutcomeJson);
const decodeHeadersJson = Schema.decodeUnknownOption(HeadersJson);
const decodeMissingFieldsJson = Schema.decodeUnknownOption(MissingFieldsJson);
const encodeHeadersJson = Schema.encodeSync(HeadersJson);
const encodeMissingFieldsJson = Schema.encodeSync(MissingFieldsJson);

/**
 * Clients that predate thread modes send none, and may send a thread loaded before the first run
 * bound one. An edit keeps the stored mode; binding a thread to a new-thread task continues it.
 */
function resolveThreadMode(
  input: Pick<ScheduledTaskUpsertInput, "threadId" | "threadMode">,
  existing: Pick<ScheduledTask, "threadId" | "threadMode"> | null,
): ScheduledTaskThreadMode {
  if (input.threadMode !== undefined) return input.threadMode;
  const stored = existing === null ? "new_thread" : scheduledTaskThreadMode(existing);
  return stored === "new_thread" && input.threadId != null ? "continue" : stored;
}

interface ScheduledTaskRow {
  readonly task_id: string;
  readonly title: string;
  readonly prompt: string;
  readonly enabled: number;
  readonly schedule_json: string;
  readonly project_id: string;
  readonly thread_id: string | null;
  readonly thread_mode: string;
  readonly workspace_strategy_json: string;
  readonly model_selection_json: string;
  readonly runtime_mode: string;
  readonly interaction_mode: string;
  readonly created_by: string;
  readonly creation_source: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly next_run_at: string | null;
  readonly last_run_at: string | null;
  readonly last_run_status: string;
  readonly last_run_error: string | null;
  readonly run_count: number;
  readonly gate_script: string | null;
  readonly gate_timeout_seconds: number | null;
  readonly gate_state_json: string | null;
  readonly gate_generation: number;
  readonly last_gate_outcome: string | null;
  readonly last_gate_output_preview: string | null;
  readonly gate_skipped_count: number;
  readonly webhook_token: string | null;
  readonly webhook_secret: string | null;
}

interface WebhookDeliveryRow {
  readonly delivery_id: string;
  readonly task_id: string;
  readonly received_at: string;
  readonly method: string;
  readonly query: string;
  readonly headers_json: string;
  readonly body: string;
  readonly body_bytes: number;
  readonly body_truncated: number;
  readonly outcome: string;
  readonly signature_verified: number;
  readonly missing_fields_json: string;
  readonly rendered_prompt: string | null;
  readonly pending_window: number;
  readonly error: string | null;
}

export class ScheduledTaskService extends Context.Service<
  ScheduledTaskService,
  {
    readonly list: () => Effect.Effect<ScheduledTaskListResult, ScheduledTaskError>;
    readonly find: (id: ScheduledTaskId) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
    /** Like `find`, but waits out a run in progress so `nextRunAt` reflects its completion. */
    readonly findSettled: (
      id: ScheduledTaskId,
    ) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
    readonly subscribeList: () => Stream.Stream<ScheduledTaskListResult, ScheduledTaskError>;
    readonly upsert: (
      input: ScheduledTaskUpsertInput,
      options?: { readonly canOperateTerminal?: boolean },
    ) => Effect.Effect<
      ScheduledTaskMutationResult,
      ScheduledTaskError | EnvironmentAuthorizationError
    >;
    readonly setEnabled: (
      input: ScheduledTaskSetEnabledInput,
      options?: { readonly canOperateTerminal?: boolean },
    ) => Effect.Effect<
      ScheduledTaskMutationResult,
      ScheduledTaskError | EnvironmentAuthorizationError
    >;
    readonly delete: (
      input: ScheduledTaskDeleteInput,
    ) => Effect.Effect<ScheduledTaskDeleteResult, ScheduledTaskError>;
    /** Deletes only tasks that still target this thread, including their webhook deliveries. */
    readonly deleteForThread: (threadId: ThreadId) => Effect.Effect<void, ScheduledTaskError>;
    /** Points tasks bound to these threads at the project the threads moved to. */
    readonly moveThreadTasks: (input: {
      readonly threadIds: ReadonlyArray<ThreadId>;
      readonly projectId: ProjectId;
    }) => Effect.Effect<void, ScheduledTaskError>;
    /** The dispatched thread, or null if dispatch failed; leaves the task's binding unchanged. */
    readonly runNow: (
      input: ScheduledTaskRunNowInput,
      options?: { readonly canOperateTerminal?: boolean },
    ) => Effect.Effect<
      ScheduledTaskRunNowResult & { readonly threadId: ThreadId | null },
      ScheduledTaskError | EnvironmentAuthorizationError
    >;
    readonly rotateWebhookToken: (
      input: ScheduledTaskRotateWebhookTokenInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly listWebhookDeliveries: (
      input: ScheduledTaskListWebhookDeliveriesInput,
    ) => Effect.Effect<ScheduledTaskListWebhookDeliveriesResult, ScheduledTaskError>;
    readonly getWebhookDelivery: (
      input: ScheduledTaskGetWebhookDeliveryInput,
    ) => Effect.Effect<ScheduledTaskGetWebhookDeliveryResult, ScheduledTaskError>;
    /** Verifies, logs and dispatches; returns after logging while the run continues in the background. */
    readonly triggerWebhook: (
      request: WebhookTriggerRequest,
    ) => Effect.Effect<WebhookTriggerResult, ScheduledTaskError>;
  }
>()("t3/scheduledTasks/ScheduledTaskService") {}

function taskError(message: string, input?: { taskId?: ScheduledTaskId; cause?: unknown }) {
  return new ScheduledTaskError({
    message,
    ...(input?.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(input?.cause === undefined ? {} : { cause: input.cause }),
  });
}

function iso(value: DateTime.DateTime): string {
  return DateTime.formatIso(DateTime.toUtc(value));
}

const RUN_OUTCOME_WAIT_MS = 24 * 60 * 60 * 1_000;
const HELD_OCCURRENCE_ERROR =
  "A previous occurrence is held in the thread queue. Resume or remove it to run this task again.";
const UNSUCCESSFUL_RUN_ERRORS = {
  failed: "The run failed.",
  interrupted: "The run was stopped.",
  cancelled: "The run was cancelled.",
  rolled_back: "The run was rolled back.",
} as const;
const localNow = DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);

function nextRunAt(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  from: DateTime.DateTime,
): string | null {
  if (!task.enabled) return null;
  // Decoded intervals can overflow DateTime; unrepresentable occurrences have no next run.
  try {
    const next = nextScheduledRunAt(task.schedule, from);
    return next !== null && Number.isFinite(DateTime.toEpochMillis(next)) ? iso(next) : null;
  } catch {
    return null;
  }
}

/**
 * Next run after a run that started at `lastRunAt`. A one-time task counts from that
 * start, so a manual run that began before its time does not use it up. The others
 * never count from before it: a wall clock that steps back mid-run (WSL2 does) would
 * otherwise hand out the slot that just fired again.
 */
function nextRunAfterRun(
  task: Pick<ScheduledTask, "enabled" | "schedule" | "lastRunAt">,
  now: DateTime.Zoned,
): string | null {
  const startedAt = task.lastRunAt === null ? Option.none() : DateTime.make(task.lastRunAt);
  if (Option.isNone(startedAt)) return nextRunAt(task, now);
  return nextRunAt(
    task,
    task.schedule.type === "once"
      ? startedAt.value
      : DateTime.max(DateTime.setZone(startedAt.value, now.zone), now),
  );
}

/** An enabled one-time task with a past time would never run, so saving it is an error. */
function requireFutureOnce(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  now: DateTime.DateTime,
  taskId: ScheduledTaskId,
) {
  return task.enabled && task.schedule.type === "once" && nextRunAt(task, now) === null
    ? taskError("The run time has passed. Pick a time in the future.", { taskId })
    : Effect.void;
}

function errorMessage(error: unknown): string {
  const failure = Cause.isCause(error) ? Cause.squash(error) : error;
  return failure instanceof Error ? failure.message : String(failure);
}

function dispatchErrorMessage(cause: Cause.Cause<unknown>): string {
  const failure = Cause.squash(cause);
  // Direct orchestration refusals are user-facing; nested defects can contain private data.
  if (isOrchestratorDispatchError(failure) && typeof failure.cause === "string") {
    return userFacingDispatchErrorMessage(failure.cause) ?? errorMessage(failure);
  }
  // A launch's string causes are its own short reasons, such as "Project no longer exists.";
  // its message only names the command id and step.
  if (isThreadLaunchError(failure) && typeof failure.cause === "string") {
    return failure.cause;
  }
  return errorMessage(failure);
}

/** A thread that moved to another environment refuses every later run here too. */
function threadMovedAway(cause: Cause.Cause<unknown>): boolean {
  const failure = Cause.squash(cause);
  return isOrchestratorThreadMovedError(failure) && failure.state === "departed";
}

function webhookPath(taskId: string, token: string): string {
  return `${WEBHOOK_ROUTE_PREFIX}/${encodeURIComponent(taskId)}/${token}`;
}

function webhookEndpoint(
  row: Pick<ScheduledTaskRow, "task_id" | "webhook_token" | "webhook_secret">,
  origin: WebhookOrigin | null,
): ScheduledTask["webhook"] {
  if (row.webhook_token === null) return undefined;
  const base = origin?.relayHookBaseUrl ?? null;
  return {
    path: webhookPath(row.task_id, row.webhook_token),
    url: base === null ? null : `${base}/${encodeURIComponent(row.task_id)}/${row.webhook_token}`,
    hasSecret: row.webhook_secret !== null,
  };
}

// Runs per task row; list and lookup operations already own the span.
const decodeRow = Effect.fnUntraced(
  function* (row: ScheduledTaskRow, origin: WebhookOrigin | null = null) {
    const schedule = yield* decodeScheduleJson(row.schedule_json);
    const webhook = schedule.type === "webhook" ? webhookEndpoint(row, origin) : undefined;
    const workspaceStrategy = yield* decodeWorkspaceStrategyJson(row.workspace_strategy_json);
    const modelSelection = yield* decodeModelSelectionJson(row.model_selection_json);
    return yield* decodeTask({
      id: row.task_id,
      title: row.title,
      prompt: row.prompt,
      enabled: row.enabled === 1,
      schedule,
      projectId: row.project_id,
      threadId: row.thread_id,
      threadMode: row.thread_mode,
      workspaceStrategy,
      modelSelection,
      runtimeMode: row.runtime_mode,
      interactionMode: row.interaction_mode,
      createdBy: row.created_by,
      creationSource: row.creation_source,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
      lastRunStatus: row.last_run_status,
      lastRunError: row.last_run_error,
      runCount: row.run_count,
      gateScript: row.gate_script,
      gateTimeoutSeconds: row.gate_timeout_seconds,
      lastGateOutcome: row.last_gate_outcome,
      lastGateOutputPreview: row.last_gate_output_preview,
      gateSkippedCount: row.gate_skipped_count,
      ...(webhook === undefined ? {} : { webhook }),
    });
  },
  (effect, row, _origin?) =>
    effect.pipe(
      Effect.mapError((cause) => {
        const taskId = decodeTaskId(row.task_id);
        return taskError("Could not decode schedule task row.", {
          ...(Option.isSome(taskId) ? { taskId: taskId.value } : {}),
          cause,
        });
      }),
    ),
);

export const listDueTasks = Effect.fn("ScheduledTaskService.listDueTasks")(function* (
  now: DateTime.DateTime,
  excludeTaskIds: ReadonlyArray<ScheduledTaskId> = [],
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* (
    excludeTaskIds.length === 0
      ? sql<ScheduledTaskRow>`
          SELECT * FROM scheduled_tasks
          WHERE enabled = 1 AND next_run_at IS NOT NULL
            AND next_run_at <= ${iso(now)} AND last_run_status <> 'running'
          ORDER BY next_run_at ASC, task_id ASC
        `
      : sql<ScheduledTaskRow>`
          SELECT * FROM scheduled_tasks
          WHERE enabled = 1 AND next_run_at IS NOT NULL
            AND next_run_at <= ${iso(now)} AND last_run_status <> 'running'
            AND task_id NOT IN ${sql.in(excludeTaskIds)}
          ORDER BY next_run_at ASC, task_id ASC
        `
  ).pipe(NodeSqliteClient.readOnly);
  const tasks: ScheduledTask[] = [];
  for (const row of rows) {
    const decoded = yield* Effect.result(decodeRow(row));
    if (Result.isSuccess(decoded)) {
      const task = decoded.success;
      // next_run_at is freeform; skip unparseable values before they defect the poll.
      if (task.nextRunAt === null || Option.isSome(DateTime.make(task.nextRunAt))) {
        tasks.push(task);
      } else {
        yield* Effect.logWarning("Skipping schedule task row with invalid next_run_at", {
          taskId: row.task_id,
        });
      }
    } else {
      yield* Effect.logWarning("Skipping undecodable schedule task row", {
        taskId: row.task_id,
        cause: decoded.failure,
      });
    }
  }
  return tasks;
});

export const layer = Layer.effect(
  ScheduledTaskService,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;
    const digest = yield* Digest.Digest;
    const mac = yield* Mac.Mac;
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const serviceScope = yield* Effect.scope;
    const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const secretRequests = yield* SecretRequests.SecretRequests;
    const scheduler = yield* Scheduler.Scheduler;
    const readWebhookOrigin = yield* ScheduledTaskWebhookOrigin;
    const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
    const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
    const pathService = yield* Effect.serviceOption(Path.Path);
    const projectStore = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
    // A folder that is not a Git repository, Scratch included, cannot hold a worktree.
    // Checked at fire time too: rows saved before this fallback, or whose folder has
    // since stopped being a repository, still carry a worktree strategy. Selected tracked
    // repositories get worktrees whether or not the project folder is a repository.
    const resolveWorkspaceStrategy = Effect.fn("ScheduledTaskService.resolveWorkspaceStrategy")(
      function* (projectId: ProjectId, strategy: ScheduledTask["workspaceStrategy"]) {
        return strategy.type === "worktree" &&
          ((yield* managedFolders.isScratchProject(projectId)) ||
            ((strategy.repositories ?? []).length === 0 &&
              (yield* threadLaunch.isNonGitProject(projectId))))
          ? ({ type: "root" } as const)
          : strategy;
      },
    );
    const webhookPolicyOrganization = ManagedPolicy.deniedBy(managedPolicy, "webhookTasks");
    // Existing webhook tasks stay stored but report why they do not run.
    const webhookPolicyBlock =
      webhookPolicyOrganization === undefined
        ? undefined
        : managedPolicyDeniedMessage(webhookPolicyOrganization, "webhook tasks");
    const gateScriptPolicyBlock = () =>
      managedRuntimeModeDenial(managedPolicy.summary, "full-access");
    const gateScriptDenial = (
      task: Pick<ScheduledTask, "gateScript" | "runtimeMode" | "interactionMode">,
    ): string | undefined => {
      if (task.gateScript == null) return undefined;
      const policyDenial = gateScriptPolicyBlock();
      if (policyDenial !== undefined) return policyDenial;
      if (task.runtimeMode !== "full-access" || task.interactionMode !== "default") {
        return "Gate scripts run shell commands on the server and require full-access/default permissions.";
      }
      return undefined;
    };
    const boundThreadGateDenial = (threadId: ThreadId | null) =>
      threadId === null
        ? Effect.succeed<string | undefined>(undefined)
        : threadManagement.getThreadShell(threadId).pipe(
            Effect.map((shell) => {
              if (shell === null || shell.deletedAt !== null) {
                return "Could not verify bound thread permissions for gate script.";
              }
              return shell.runtimeMode !== "full-access" || shell.interactionMode !== "default"
                ? "Gate scripts run shell commands on the server and require full-access/default permissions."
                : undefined;
            }),
            Effect.orElseSucceed(
              () => "Could not verify bound thread permissions for gate script.",
            ),
          );
    const withPolicy = (task: ScheduledTask): ScheduledTask => {
      if (webhookPolicyBlock !== undefined && task.schedule.type === "webhook") {
        return { ...task, blockedByPolicy: webhookPolicyBlock };
      }
      if (task.gateScript != null) {
        const gatePolicyBlock = gateScriptPolicyBlock();
        if (gatePolicyBlock !== undefined) {
          return { ...task, blockedByPolicy: gatePolicyBlock };
        }
      }
      return task;
    };
    const webhookPermits = yield* Ref.make<ReadonlyMap<ScheduledTaskId, Semaphore.Semaphore>>(
      new Map(),
    );
    // Include creation time so late deliveries cannot decrement a recreated task's count.
    const webhookQueued = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
    const webhookRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(new Map());
    const webhookRejectedRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(
      new Map(),
    );
    const webhookDedupeLogWindows = yield* Ref.make<
      ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>
    >(new Map());
    const pendingInFlight = yield* Ref.make<ReadonlySet<string>>(new Set());
    const webhookFilteredLogWindows = yield* Ref.make<
      ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>
    >(new Map());
    const activeRuns = yield* Ref.make<ReadonlySet<ScheduledTaskId>>(new Set());
    const dueGateInFlight = yield* Ref.make<ReadonlySet<ScheduledTaskId>>(new Set());
    const dueGateSemaphore = yield* Semaphore.make(DUE_TASK_CONCURRENCY);
    // Notifications re-emit the full list; slow subscribers need only the newest dirty signal.
    const changesPubSub = yield* PubSub.sliding<void>(1);
    const dueTasks = DueHint.make();
    const pendingWebhooks = DueHint.make();
    // Every scheduled_tasks write that can change next_run_at, enabled or run state notifies.
    const notifyChanged = dueTasks.invalidate.pipe(
      Effect.andThen(PubSub.publish(changesPubSub, undefined)),
      Effect.asVoid,
    );

    const selectAllRows = () =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        run_count,
        gate_script,
        gate_timeout_seconds,
        gate_state_json,
        gate_generation,
        last_gate_outcome,
        last_gate_output_preview,
        gate_skipped_count,
        webhook_token,
        webhook_secret
      FROM scheduled_tasks
      -- Not updated_at: toggles, runs and edits rewrite it, and clients render
      -- this order as-is, so rows would move under the pointer.
      ORDER BY created_at DESC, task_id ASC
    `.pipe(NodeSqliteClient.readOnly);

    const listRows = Effect.fn("ScheduledTaskService.listRows")(function* () {
      const rows = yield* selectAllRows();
      const origin = yield* readWebhookOrigin;
      return yield* Effect.forEach(
        rows,
        (row) => decodeRow(row, origin).pipe(Effect.map(withPolicy)),
        { concurrency: 1 },
      );
    });

    const getRows = (id: ScheduledTaskId) =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        run_count,
        gate_script,
        gate_timeout_seconds,
        gate_state_json,
        gate_generation,
        last_gate_outcome,
        last_gate_output_preview,
        gate_skipped_count,
        webhook_token,
        webhook_secret
      FROM scheduled_tasks
      WHERE task_id = ${id}
    `.pipe(NodeSqliteClient.readOnly);

    const findTask = Effect.fn("ScheduledTaskService.findTask")(function* (id: ScheduledTaskId) {
      const rows = yield* getRows(id).pipe(
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );
      const row = rows[0];
      if (row === undefined) return null;
      return withPolicy(yield* decodeRow(row, yield* readWebhookOrigin));
    });

    // A run's turn can finish before runTask records it, so wait for the completion write.
    const findSettled = Effect.fn("ScheduledTaskService.findSettled")(function* (
      id: ScheduledTaskId,
    ) {
      // Subscribe before reading so a write between the read and the wait still wakes it.
      const subscription = yield* PubSub.subscribe(changesPubSub);
      while (true) {
        const task = yield* findTask(id);
        if (task?.lastRunStatus !== "running") return task;
        yield* PubSub.take(subscription);
      }
    }, Effect.scoped);

    const findWebhookCredentials = (id: ScheduledTaskId) =>
      getRows(id).pipe(
        Effect.map((rows) =>
          rows[0] === undefined
            ? null
            : { token: rows[0].webhook_token, secret: rows[0].webhook_secret },
        ),
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );

    const newWebhookToken = random.randomBytes(32).pipe(
      Effect.map((bytes) => Buffer.from(bytes).toString("base64url")),
      Effect.mapError((cause) => taskError("Could not generate webhook token.", { cause })),
    );

    const loadTask = Effect.fn("ScheduledTaskService.loadTask")(function* (id: ScheduledTaskId) {
      const task = yield* findTask(id);
      if (task === null) {
        return yield* taskError("Schedule task not found.", { taskId: id });
      }
      return task;
    });

    // Run transitions own run-state columns; settings saves must not overwrite them.
    // Check existence in the write so edits cannot undo concurrent deletion.
    const saveTask = (
      task: ScheduledTask,
      requireExisting: boolean,
      /** The schedule this save read, when it left the schedule unchanged. */
      keptSchedule: ScheduledTask["schedule"] | null,
      /** The thread this save unbinds; any other stored thread is kept. */
      unboundThreadId: ThreadId | null,
      webhook: {
        readonly token: string | null;
        readonly secret: string | null;
        readonly secretChanged: boolean;
      },
    ) =>
      sql<{ task_id: string }>`
        INSERT INTO scheduled_tasks (
          task_id,
          title,
          prompt,
          enabled,
          schedule_json,
          project_id,
          thread_id,
          thread_mode,
          workspace_strategy_json,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          created_by,
          creation_source,
          created_at,
          updated_at,
          next_run_at,
          last_run_at,
          last_run_status,
          last_run_error,
          run_count,
          gate_script,
          gate_timeout_seconds,
          last_gate_outcome,
          last_gate_output_preview,
          gate_skipped_count,
          webhook_token,
          webhook_secret
        )
        SELECT
          ${task.id},
          ${task.title},
          ${task.prompt},
          ${task.enabled ? 1 : 0},
          ${JSON.stringify(task.schedule)},
          ${task.projectId},
          ${task.threadId},
          ${scheduledTaskThreadMode(task)},
          ${JSON.stringify(task.workspaceStrategy)},
          ${JSON.stringify(task.modelSelection)},
          ${task.runtimeMode},
          ${task.interactionMode},
          ${task.createdBy},
          ${task.creationSource},
          ${task.createdAt},
          ${task.updatedAt},
          ${task.nextRunAt},
          ${task.lastRunAt},
          ${task.lastRunStatus},
          ${task.lastRunError},
          ${task.runCount},
          ${task.gateScript ?? null},
          ${task.gateTimeoutSeconds ?? null},
          ${task.lastGateOutcome ?? null},
          ${task.lastGateOutputPreview ?? null},
          ${task.gateSkippedCount ?? 0},
          ${webhook.token},
          ${webhook.secret}
        WHERE ${requireExisting ? 0 : 1} = 1
           OR EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${task.id})
        ON CONFLICT (task_id)
        DO UPDATE SET
          title = excluded.title,
          prompt = excluded.prompt,
          enabled = excluded.enabled,
          schedule_json = excluded.schedule_json,
          project_id = excluded.project_id,
          -- A first run may bind the thread while this save is in flight, so a save
          -- without a thread keeps any thread but the one it unbinds.
          thread_id = CASE
            WHEN excluded.thread_mode = 'new_thread' THEN NULL
            WHEN excluded.project_id != scheduled_tasks.project_id THEN excluded.thread_id
            ELSE COALESCE(excluded.thread_id, NULLIF(scheduled_tasks.thread_id, ${unboundThreadId}))
          END,
          thread_mode = excluded.thread_mode,
          workspace_strategy_json = excluded.workspace_strategy_json,
          model_selection_json = excluded.model_selection_json,
          runtime_mode = excluded.runtime_mode,
          interaction_mode = excluded.interaction_mode,
          gate_script = excluded.gate_script,
          gate_generation = CASE
            WHEN scheduled_tasks.gate_script IS NOT excluded.gate_script
            THEN scheduled_tasks.gate_generation + 1
            ELSE scheduled_tasks.gate_generation
          END,
          gate_timeout_seconds = CASE
            WHEN excluded.gate_script IS NULL THEN NULL
            ELSE excluded.gate_timeout_seconds
          END,
          gate_state_json = CASE
            WHEN excluded.gate_script IS NULL THEN NULL
            ELSE scheduled_tasks.gate_state_json
          END,
          last_gate_outcome = CASE
            WHEN excluded.gate_script IS NULL THEN NULL
            ELSE scheduled_tasks.last_gate_outcome
          END,
          last_gate_output_preview = CASE
            WHEN excluded.gate_script IS NULL THEN NULL
            ELSE scheduled_tasks.last_gate_output_preview
          END,
          gate_skipped_count = CASE
            WHEN excluded.gate_script IS NULL THEN 0
            ELSE scheduled_tasks.gate_skipped_count
          END,
          updated_at = excluded.updated_at,
          -- Keep a next_run_at that a finishing run moved during this save, unless
          -- another edit changed the schedule or enabled state meanwhile.
          next_run_at = CASE
            WHEN ${keptSchedule === null ? 0 : 1} = 1
              AND scheduled_tasks.schedule_json IN (
                excluded.schedule_json,
                ${keptSchedule === null ? null : JSON.stringify(keptSchedule)}
              )
              AND scheduled_tasks.enabled = excluded.enabled
            THEN scheduled_tasks.next_run_at
            ELSE excluded.next_run_at
          END,
          -- Only rotate changes a live token, so a save racing a rotation
          -- cannot bring the old URL back.
          webhook_token = CASE
            WHEN excluded.webhook_token IS NULL THEN NULL
            ELSE COALESCE(scheduled_tasks.webhook_token, excluded.webhook_token)
          END,
          webhook_secret = CASE
            WHEN ${webhook.secretChanged ? 1 : 0} = 1 THEN excluded.webhook_secret
            ELSE scheduled_tasks.webhook_secret
          END
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not save schedule task.", { taskId: task.id, cause }),
        ),
        Effect.flatMap((rows) =>
          rows.length > 0
            ? Effect.void
            : taskError("Schedule task not found.", { taskId: task.id }),
        ),
      );

    const deleteRow = (id: ScheduledTaskId) =>
      sql
        .withTransaction(
          sql`DELETE FROM scheduled_task_webhook_deliveries WHERE task_id = ${id}`.pipe(
            Effect.andThen(sql`DELETE FROM scheduled_tasks WHERE task_id = ${id}`),
          ),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not delete schedule task.", { taskId: id, cause }),
          ),
        );

    const markRunning = Effect.fn("markRunning")(function* (
      id: ScheduledTaskId,
      startedAtIso: string,
      webhookDeliveryId?: string,
      gateGuard?: {
        readonly createdAt: string;
        readonly updatedAt: string;
        readonly projectId: ProjectId;
        readonly gateScript: string;
        readonly expectedGateGeneration: number;
      },
    ) {
      const rows = yield* sql<{ task_id: string }>`
        UPDATE scheduled_tasks
        SET updated_at = ${startedAtIso},
            last_run_at = ${startedAtIso},
            last_run_webhook_delivery_id = ${webhookDeliveryId ?? null},
            last_run_status = 'running',
            last_run_error = NULL,
            pending_outcome_thread_id = NULL,
            pending_outcome_message_id = NULL
        WHERE task_id = ${id}
          ${
            gateGuard === undefined
              ? sql``
              : sql`AND created_at = ${gateGuard.createdAt}
                  AND updated_at = ${gateGuard.updatedAt}
                  AND project_id = ${gateGuard.projectId}
                  AND gate_script IS ${gateGuard.gateScript}
                  AND gate_generation = ${gateGuard.expectedGateGeneration}`
          }
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not mark schedule task as running.", { taskId: id, cause }),
        ),
      );
      if (rows.length > 0) return;
      if (gateGuard !== undefined) {
        return yield* new StaleGateTaskError({
          reason: "The task was modified while the gate script was running.",
        });
      }
      return yield* taskError("Schedule task not found.", { taskId: id });
    });

    const markCompleted = (input: {
      readonly id: ScheduledTaskId;
      readonly completedAtIso: string;
      readonly nextRunAtIso: string | null;
      readonly status: "succeeded" | "failed";
      readonly error: string | null;
      readonly startedAtIso: string;
      readonly disable: boolean;
      readonly pendingOutcome: {
        readonly threadId: ThreadId;
        readonly messageId: MessageId;
      } | null;
      readonly gate: RecordedGateOutcome | null;
    }) =>
      sql`
        UPDATE scheduled_tasks
        SET updated_at = ${input.completedAtIso},
            ${input.disable ? sql`enabled = 0,` : sql``}
            next_run_at = ${input.nextRunAtIso},
            last_run_status = ${input.status},
            last_run_error = ${input.error},
            pending_outcome_thread_id = ${input.pendingOutcome?.threadId ?? null},
            pending_outcome_message_id = ${input.pendingOutcome?.messageId ?? null},
            run_count = run_count + 1
            ${
              input.gate === null
                ? sql``
                : sql`, last_gate_outcome = CASE
                    WHEN gate_script IS ${input.gate.script}
                      AND gate_generation = ${input.gate.expectedGateGeneration}
                    THEN ${input.gate.outcome}
                    ELSE last_gate_outcome
                  END,
                    last_gate_output_preview = CASE
                    WHEN gate_script IS ${input.gate.script}
                      AND gate_generation = ${input.gate.expectedGateGeneration}
                    THEN ${input.gate.outputPreview}
                    ELSE last_gate_output_preview
                  END`
            }
            ${
              input.gate !== null && input.status === "succeeded" && input.gate.stateUpdated
                ? sql`, gate_state_json = CASE
                    WHEN gate_script IS ${input.gate.script}
                      AND gate_generation = ${input.gate.expectedGateGeneration}
                    THEN ${input.gate.nextStateJson}
                    ELSE gate_state_json
                  END,
                    gate_generation = CASE
                    WHEN gate_script IS ${input.gate.script}
                      AND gate_generation = ${input.gate.expectedGateGeneration}
                    THEN gate_generation + 1
                    ELSE gate_generation
                  END`
                : sql``
            }
        WHERE task_id = ${input.id}
          AND last_run_status = 'running'
          AND last_run_at = ${input.startedAtIso}
        RETURNING task_id
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError((cause) =>
          taskError("Could not record schedule task run.", { taskId: input.id, cause }),
        ),
      );

    // A failure between markRunning and markCompleted must still write a terminal record:
    // runDueTasks skips 'running' rows forever, and the dispatch may already have gone out,
    // so next_run_at must advance. Pending webhook attempts count only with their completion.
    const releaseStuckRun = Effect.fn("ScheduledTaskService.releaseStuckRun")(
      function* (
        task: ScheduledTask,
        startedAtIso: string,
        message: string,
        pendingDeliveryId?: string,
      ) {
        const now = yield* localNow;
        const reread = yield* Effect.result(findTask(task.id));
        if (Result.isSuccess(reread) && reread.success === null) return;
        const source = Result.isSuccess(reread) && reread.success !== null ? reread.success : task;
        yield* sql`
          UPDATE scheduled_tasks
          SET last_run_status = 'failed',
              last_run_error = ${message},
              next_run_at = ${nextRunAfterRun({ ...source, lastRunAt: startedAtIso }, now)},
              updated_at = ${iso(now)},
              run_count = run_count + CASE WHEN EXISTS (
                SELECT 1 FROM scheduled_task_webhook_pending
                WHERE delivery_id = ${pendingDeliveryId ?? null} AND state = 'running'
              ) THEN 0 ELSE 1 END
          WHERE task_id = ${task.id} AND last_run_status = 'running'
        `;
        yield* notifyChanged;
      },
      (effect, task, _startedAtIso, _message, _pendingDeliveryId) =>
        effect.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not release stuck schedule task run", {
              taskId: task.id,
              cause,
            }),
          ),
        ),
    );

    // Reads only queued runs (and, for fresh-session tasks, any runs awaiting background work)
    // plus their messages, so the cost per due interval stays bounded regardless of run history.
    const unfinishedOccurrence = Effect.fn("ScheduledTaskService.unfinishedOccurrence")(function* (
      taskId: ScheduledTaskId,
      threadId: ThreadId,
      freshSession: boolean,
    ) {
      const { runs: queuedRuns, providerThreads } = freshSession
        ? yield* threadManagement.getThreadRecords(threadId, ["runs", "providerThreads"], {
            runStatuses: ["queued"],
            providerThreadsWithPendingBackgroundTasksOnly: true,
          })
        : {
            ...(yield* threadManagement.getThreadRecords(threadId, ["runs"], {
              runStatuses: ["queued"],
            })),
            providerThreads: [],
          };
      const queued = queuedRuns.filter((run) => run.status === "queued");
      // A fresh session leaves the previous one alive, so an occurrence still waiting on its
      // background work would resume beside the next one.
      const awaitingRunIds = new Set(
        freshSession
          ? providerThreads.flatMap((providerThread) =>
              (providerThread.pendingBackgroundTasks ?? []).flatMap((task) =>
                task.runId !== undefined && backgroundWorkHoldsCompletion([task])
                  ? [task.runId]
                  : [],
              ),
            )
          : [],
      );
      const awaiting =
        awaitingRunIds.size === 0
          ? []
          : (yield* threadManagement.getThreadRecords(threadId, ["runs"], {
              runIds: [...awaitingRunIds],
            })).runs.filter((run) => awaitingRunIds.has(run.id));
      if (queued.length === 0 && awaiting.length === 0) return null;
      const candidateMessageIds = new Set([...queued, ...awaiting].map((run) => run.userMessageId));
      const { messages } = yield* threadManagement.getThreadRecords(threadId, ["messages"], {
        messageIds: [...candidateMessageIds],
      });
      const taskMessageIds = new Set(
        messages
          .filter((message) => message.scheduledTaskId === taskId)
          .map((message) => message.id),
      );
      const occurrences = queued.filter((run) => taskMessageIds.has(run.userMessageId));
      return occurrences.some((run) => run.queueHeld === true)
        ? "held"
        : occurrences.length > 0
          ? "queued"
          : awaiting.some((run) => taskMessageIds.has(run.userMessageId))
            ? "awaiting"
            : null;
    });

    // The run already started the thread, so a failed write only costs the binding.
    // A thread deleted before the binding landed already ran its task cleanup, so apply that
    // cleanup here; a later deletion finds the binding. An unconfirmed lookup keeps the binding.
    const bindThread = Effect.fn("ScheduledTaskService.bindThread")(
      function* (task: ScheduledTask, threadId: ThreadId) {
        yield* sql`
          UPDATE scheduled_tasks SET thread_id = ${threadId}
          WHERE task_id = ${task.id} AND created_at = ${task.createdAt}
            AND project_id = ${task.projectId}
            AND thread_id IS NULL AND thread_mode != 'new_thread'
        `;
        const shell = yield* threadManagement.getThreadShell(threadId);
        if (shell === null || shell.deletedAt != null) yield* deleteForThread(threadId);
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not bind a scheduled task to its first thread.", cause),
      ),
    );

    // A dispatch is recorded once accepted; the turn can still fail, so follow it (from the
    // pending_outcome columns again after a restart). A one-time task whose turn completed at
    // or after its runAt is spent, so it is removed; its thread stays. A paused task always
    // has a NULL next_run_at, so that alone proves nothing.
    const recordRunOutcome = Effect.fn("ScheduledTaskService.recordRunOutcome")(function* (
      taskId: ScheduledTaskId,
      startedAtIso: string,
      threadId: ThreadId,
      messageId: MessageId,
    ) {
      const finished = sql`
        UPDATE scheduled_tasks
        SET pending_outcome_thread_id = NULL, pending_outcome_message_id = NULL
        WHERE task_id = ${taskId} AND pending_outcome_message_id = ${messageId}
      `;
      const shell = yield* threadManagement.getThreadShell(threadId);
      if (shell === null) return yield* finished;
      const thread = { projectId: shell.projectId, threadId };
      const {
        runs: [dispatched],
      } = yield* threadManagement.getProjectThreadRecords(thread, ["runs"], {
        scheduledRunMessageId: messageId,
      });
      if (dispatched === undefined) return yield* finished;
      const { run } = yield* threadManagement.waitForThread({
        ...thread,
        runId: dispatched.id,
        timeoutMs: RUN_OUTCOME_WAIT_MS,
      });
      if (run === null) return yield* finished;
      if (!ThreadManagementService.isTerminalRunStatus(run.status)) return;
      const clearHeldWarning = () =>
        sql`
          UPDATE scheduled_tasks
          SET last_run_status = 'succeeded', last_run_error = NULL
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND last_run_status = 'failed' AND last_run_error = ${HELD_OCCURRENCE_ERROR}
          RETURNING task_id
        `;
      if (run.status === "completed") {
        const cleared = yield* clearHeldWarning();
        const removed = yield* sql`
          DELETE FROM scheduled_tasks
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND last_run_status = 'succeeded' AND next_run_at IS NULL
            AND json_extract(schedule_json, '$.type') = 'once'
            AND julianday(last_run_at) >= julianday(json_extract(schedule_json, '$.runAt'))
          RETURNING task_id
        `;
        if (cleared.length > 0 || removed.length > 0) yield* notifyChanged;
        return yield* finished;
      }
      // Only the run's failed errors feed latestRootProviderFailure; a long-lived task
      // thread holds tens of thousands of items.
      const { turnItems, messages } = yield* threadManagement.getProjectThreadRecords(
        thread,
        ["turnItems", "messages"],
        {
          messageIds: [messageId],
          turnItemRunId: run.id,
          turnItemTypes: ["error"],
          turnItemStatuses: ["failed"],
        },
      );
      // A queued message promoted to a steer cancels its run and joins the active one.
      const dispatchedMessage = messages.find((message) => message.id === messageId);
      if (run.status === "cancelled" && dispatchedMessage?.runId !== run.id) {
        if (dispatchedMessage?.runId != null) {
          const cleared = yield* clearHeldWarning();
          if (cleared.length > 0) yield* notifyChanged;
        }
        return yield* finished;
      }
      const error =
        latestRootProviderFailure(run, turnItems)?.message ?? UNSUCCESSFUL_RUN_ERRORS[run.status];
      const updated = yield* sql`
        UPDATE scheduled_tasks
        SET last_run_status = 'failed', last_run_error = ${error}
        WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
          AND (last_run_status = 'succeeded'
            OR (last_run_status = 'failed' AND last_run_error = ${HELD_OCCURRENCE_ERROR}))
        RETURNING task_id
      `;
      if (updated.length > 0) yield* notifyChanged;
      yield* finished;
    });

    const watchRunOutcome = (
      taskId: ScheduledTaskId,
      startedAtIso: string,
      threadId: ThreadId,
      messageId: MessageId,
    ) =>
      recordRunOutcome(taskId, startedAtIso, threadId, messageId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not record scheduled run outcome", { taskId, cause }),
        ),
        Effect.forkIn(serviceScope),
        Effect.asVoid,
      );

    const runTask = Effect.fn("ScheduledTaskService.runTask")(function* (
      task: ScheduledTask,
      trigger: "scheduled" | "manual" | "webhook",
      webhook?: {
        readonly deliveryId: string;
        readonly prompt: string;
        readonly dispatched: Ref.Ref<boolean>;
        readonly skipGate?: boolean | undefined;
        readonly recoveredGateOutcome?: RecordedGateOutcome | null | undefined;
      },
      slot?: DateTime.DateTime,
      canOperateTerminal = true,
      deferDueGate?: (task: ScheduledTask, slot: DateTime.DateTime) => Effect.Effect<void>,
    ) {
      // Read before reserving: nothing between the reservation and its release may fail.
      const startedAt = yield* localNow;
      const startedAtIso = iso(startedAt);
      const deferredDueGate = yield* Ref.make<ScheduledTask | undefined>(undefined);
      const run = Effect.gen(function* () {
        // Re-read stale poll snapshots so deleted, paused or postponed tasks cannot fire.
        const active = yield* findTask(task.id);
        if (active === null) {
          if (webhook !== undefined) {
            return yield* new WebhookDeliverySkipped({
              reason: "The task was deleted before this delivery ran.",
            });
          }
          if (trigger !== "scheduled") {
            return yield* taskError("Schedule task not found.", { taskId: task.id });
          }
          return { task, threadId: null, dispatchFailed: false, gateSkipped: false };
        }
        if (!canOperateTerminal && active.gateScript != null) {
          return yield* rpcAuthorizationError(AuthTerminalOperateScope);
        }
        if (
          webhook !== undefined &&
          (yield* sql`SELECT 1 FROM scheduled_task_webhook_pending WHERE delivery_id = ${webhook.deliveryId} AND state = 'completed'`.pipe(
            NodeSqliteClient.readOnly,
          )).length > 0
        )
          return {
            task: { ...active, lastRunStatus: "succeeded" as const },
            threadId: null,
            dispatchFailed: false,
            gateSkipped: false,
          };
        const parsedNextRunAt =
          active.nextRunAt === null ? Option.none() : DateTime.make(active.nextRunAt);
        if (
          trigger === "scheduled" &&
          (!active.enabled ||
            Option.isNone(parsedNextRunAt) ||
            DateTime.toEpochMillis(parsedNextRunAt.value) > DateTime.toEpochMillis(startedAt) ||
            // The clock can step back after the poll picked a later slot for a missed one.
            (slot !== undefined &&
              DateTime.toEpochMillis(slot) > DateTime.toEpochMillis(startedAt)))
        ) {
          return { task: active, threadId: null, dispatchFailed: false, gateSkipped: false };
        }
        if (deferDueGate !== undefined && active.gateScript != null && slot !== undefined) {
          yield* Ref.set(deferredDueGate, active);
          return { task: active, threadId: null, dispatchFailed: false, gateSkipped: false };
        }
        // A thread that stays busy would otherwise collect one copy of the
        // prompt per interval. A failed read falls through to the normal send.
        if (
          trigger === "scheduled" &&
          active.schedule.type !== "once" &&
          active.threadId !== null
        ) {
          const occurrence = yield* unfinishedOccurrence(
            active.id,
            ThreadId.make(active.threadId),
            scheduledTaskThreadMode(active) === "fresh_session",
          ).pipe(Effect.orElseSucceed(() => null));
          if (occurrence !== null) {
            yield* rescheduleMissedRun(
              active,
              startedAt,
              occurrence === "awaiting"
                ? "previous occurrence still awaiting background work"
                : "previous occurrence still queued",
              occurrence === "held" ? HELD_OCCURRENCE_ERROR : undefined,
            );
            return { task: active, threadId: null, dispatchFailed: false, gateSkipped: false };
          }
        }
        // Reject queued deliveries after pause, same-id recreation or trigger changes.
        if (webhook !== undefined) {
          const reason =
            active.createdAt !== task.createdAt
              ? "The task was replaced before this delivery ran."
              : active.schedule.type !== "webhook"
                ? "The task's trigger changed before this delivery ran."
                : webhookPolicyBlock !== undefined
                  ? webhookPolicyBlock
                  : !active.enabled
                    ? "The task was paused before this delivery ran."
                    : null;
          if (reason !== null) return yield* new WebhookDeliverySkipped({ reason });
        }

        const handleStaleGate = Effect.fn("handleStaleGate")(function* (
          reason: string,
          latest: ScheduledTask | null,
        ) {
          if (webhook !== undefined) {
            return yield* new WebhookDeliverySkipped({ reason });
          }
          if (trigger === "manual") {
            return yield* taskError(reason, { taskId: active.id });
          }
          return {
            task: latest ?? active,
            threadId: null,
            dispatchFailed: false,
            gateSkipped: false,
          };
        });

        const recordPreDispatchGateFailure = Effect.fn("recordPreDispatchGateFailure")(function* (
          gateScriptValue: string,
          message: string,
          preview: string,
        ) {
          const failedAt = yield* localNow;
          const origin = yield* readWebhookOrigin;
          const write = Effect.gen(function* () {
            const [row] = yield* getRows(active.id);
            const current = row === undefined ? null : withPolicy(yield* decodeRow(row, origin));
            if (current === null) return { recorded: active, written: false };
            const nextRunAtIso = nextRunAfterRun({ ...current, lastRunAt: startedAtIso }, failedAt);
            const failedTask: ScheduledTask = {
              ...current,
              updatedAt: iso(failedAt),
              nextRunAt: nextRunAtIso,
              lastRunStatus: "failed",
              lastRunError: message,
              lastGateOutcome: "failed",
              lastGateOutputPreview: preview,
            };
            const updated = yield* sql<{ task_id: string }>`
              UPDATE scheduled_tasks
              SET updated_at = ${failedTask.updatedAt},
                  next_run_at = ${nextRunAtIso},
                  last_run_status = 'failed',
                  last_run_error = ${message},
                  last_gate_outcome = 'failed',
                  last_gate_output_preview = ${preview}
              WHERE task_id = ${active.id}
                AND created_at = ${active.createdAt}
                AND updated_at = ${active.updatedAt}
                AND project_id = ${active.projectId}
                AND gate_script IS ${gateScriptValue}
              RETURNING task_id
            `;
            return {
              recorded: updated.length > 0 ? failedTask : current,
              written: updated.length > 0,
            };
          });
          const { recorded, written } = yield* sql
            .withTransaction(write)
            .pipe(
              Effect.mapError((cause) =>
                isScheduledTaskError(cause)
                  ? cause
                  : taskError("Could not record gate failure.", { taskId: active.id, cause }),
              ),
            );
          if (written) yield* notifyChanged;
          return recorded;
        });

        const failGateBeforeDispatch = Effect.fn("failGateBeforeDispatch")(function* (
          gateScriptValue: string,
          message: string,
          preview = message,
        ) {
          if (webhook !== undefined) {
            return yield* new WebhookDeliverySkipped({ reason: message });
          }
          if (trigger === "manual") {
            return yield* taskError(message, { taskId: active.id });
          }
          const recorded = yield* recordPreDispatchGateFailure(gateScriptValue, message, preview);
          return {
            task: recorded,
            threadId: null,
            dispatchFailed: true,
            gateSkipped: false,
          };
        });

        const postGateStaleReason = Effect.fn("postGateStaleReason")(function* (
          current: ScheduledTask | null,
        ) {
          if (current === null) {
            return "The task was deleted while the gate script was running.";
          }
          if (current.createdAt !== active.createdAt) {
            return "The task was replaced while the gate script was running.";
          }
          if (trigger === "webhook" && current.schedule.type !== "webhook") {
            return "The task's trigger changed while the gate script was running.";
          }
          if (trigger === "webhook" && webhookPolicyBlock !== undefined) {
            return webhookPolicyBlock;
          }
          if ((trigger === "scheduled" || trigger === "webhook") && !current.enabled) {
            return "The task was paused while the gate script was running.";
          }
          if (!gateConfigMatches(active, current)) {
            return "The task was modified while the gate script was running.";
          }
          if (trigger === "scheduled" && current.nextRunAt !== active.nextRunAt) {
            return "The task schedule changed while the gate script was running.";
          }
          const policyDenial =
            gateScriptDenial(current) ?? (yield* boundThreadGateDenial(current.threadId));
          if (policyDenial !== undefined) {
            return policyDenial;
          }
          return null;
        });

        const basePrompt = webhook?.prompt ?? active.prompt;
        let prompt = basePrompt;
        const gateScript = active.gateScript ?? null;
        let gateOutcome: RecordedGateOutcome | null = webhook?.recoveredGateOutcome ?? null;
        let gateGuard:
          | {
              readonly createdAt: string;
              readonly updatedAt: string;
              readonly projectId: ProjectId;
              readonly gateScript: string;
              readonly expectedGateGeneration: number;
            }
          | undefined = undefined;
        if (gateScript !== null && webhook?.skipGate !== true) {
          const preGateDenial =
            gateScriptDenial(active) ?? (yield* boundThreadGateDenial(active.threadId));
          if (preGateDenial !== undefined) {
            return yield* failGateBeforeDispatch(gateScript, preGateDenial);
          }
          if (Option.isNone(spawner) || Option.isNone(fileSystem) || Option.isNone(pathService)) {
            return yield* failGateBeforeDispatch(
              gateScript,
              "Gate script execution is unavailable on this server.",
            );
          }
          const [stateRow] = yield* sql<{
            readonly gate_state_json: string | null;
            readonly gate_generation: number;
          }>`
            SELECT gate_state_json, gate_generation
            FROM scheduled_tasks
            WHERE task_id = ${active.id}
              AND created_at = ${active.createdAt}
              AND updated_at = ${active.updatedAt}
              AND project_id = ${active.projectId}
              AND gate_script IS ${gateScript}
          `.pipe(
            NodeSqliteClient.readOnly,
            Effect.mapError((cause) =>
              taskError("Could not read schedule task gate state.", { taskId: active.id, cause }),
            ),
          );
          if (stateRow === undefined) {
            return yield* handleStaleGate(
              "The task was modified while the gate script was running.",
              yield* findTask(active.id),
            );
          }
          const expectedGateGeneration = stateRow.gate_generation;
          let gateCwd: string | null = null;
          if (active.threadId !== null) {
            const shell = yield* threadManagement
              .getThreadShell(ThreadId.make(active.threadId))
              .pipe(Effect.orElseSucceed(() => null));
            gateCwd = shell?.worktreePath ?? null;
          }
          if (gateCwd === null && active.workspaceStrategy.type === "existing_worktree") {
            gateCwd = active.workspaceStrategy.worktreePath;
          }
          if (gateCwd === null && Option.isSome(projectStore)) {
            const project = yield* projectStore.value
              .get(active.projectId)
              .pipe(Effect.orElseSucceed(() => Option.none()));
            if (Option.isSome(project)) gateCwd = project.value.workspaceRoot;
          }
          if (gateCwd === null) {
            const [projectRow] = yield* sql<{ readonly workspace_root: string }>`
              SELECT workspace_root FROM projection_projects
              WHERE project_id = ${active.projectId} AND deleted_at IS NULL
            `.pipe(
              NodeSqliteClient.readOnly,
              Effect.orElseSucceed(() => []),
            );
            gateCwd = projectRow?.workspace_root ?? null;
          }
          if (gateCwd === null) {
            return yield* failGateBeforeDispatch(
              gateScript,
              "Could not resolve workspace directory for gate script.",
            );
          }

          const gateResult = yield* runGateScript({
            taskId: active.id,
            script: gateScript,
            cwd: gateCwd,
            timeoutSeconds: active.gateTimeoutSeconds,
            previousStateJson: stateRow.gate_state_json,
          }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
            Effect.provideService(FileSystem.FileSystem, fileSystem.value),
            Effect.provideService(Path.Path, pathService.value),
          );

          // Reload and revalidate after the gate wait (up to 5 minutes) before mutating state or dispatching.
          const postGate = yield* findTask(active.id);
          const staleReason = yield* postGateStaleReason(postGate);
          if (staleReason !== null) {
            return yield* handleStaleGate(staleReason, postGate);
          }

          if (gateResult.outcome === "skipped") {
            if (gateResult.diagnostics !== null) {
              yield* Effect.logDebug("Scheduled task gate script skipped with stderr diagnostics", {
                taskId: active.id,
                stderrBytes: Buffer.byteLength(gateResult.diagnostics, "utf8"),
              });
            }
            const skippedAt = yield* localNow;
            const origin = yield* readWebhookOrigin;
            const skipRecord = Effect.gen(function* () {
              const [row] = yield* getRows(active.id);
              const current = row === undefined ? null : withPolicy(yield* decodeRow(row, origin));
              if (
                row === undefined ||
                current === null ||
                row.gate_generation !== expectedGateGeneration ||
                !gateConfigMatches(active, current) ||
                ((trigger === "scheduled" || trigger === "webhook") && !current.enabled) ||
                (trigger === "scheduled" && current.nextRunAt !== active.nextRunAt) ||
                gateScriptDenial(current) !== undefined
              ) {
                return { recorded: current ?? active, written: false, stale: true };
              }
              // Advance next_run_at using startedAtIso in memory without overwriting last_run_at.
              const nextRunAtIso = nextRunAfterRun(
                { ...current, lastRunAt: startedAtIso },
                skippedAt,
              );
              const skippedTask: ScheduledTask = {
                ...current,
                updatedAt: iso(skippedAt),
                nextRunAt: nextRunAtIso,
                lastGateOutcome: "skipped",
                lastGateOutputPreview: null,
                gateSkippedCount: (current.gateSkippedCount ?? 0) + 1,
              };
              const updated = yield* sql<{ task_id: string }>`
                UPDATE scheduled_tasks
                SET updated_at = ${skippedTask.updatedAt},
                    next_run_at = ${nextRunAtIso},
                    last_gate_outcome = 'skipped',
                    last_gate_output_preview = NULL,
                    gate_skipped_count = gate_skipped_count + 1
                    ${
                      gateResult.stateUpdated
                        ? sql`, gate_state_json = ${gateResult.nextStateJson},
                            gate_generation = gate_generation + 1`
                        : sql``
                    }
                WHERE task_id = ${active.id}
                  AND created_at = ${active.createdAt}
                  AND updated_at = ${active.updatedAt}
                  AND project_id = ${active.projectId}
                  AND gate_script IS ${gateScript}
                  AND gate_generation = ${expectedGateGeneration}
                RETURNING task_id
              `;
              if (updated.length === 0) {
                return { recorded: current, written: false, stale: true };
              }
              if (webhook !== undefined) {
                yield* sql`
                  UPDATE scheduled_task_webhook_pending SET state = 'completed'
                  WHERE delivery_id = ${webhook.deliveryId} AND state NOT IN ('completed', 'failed')
                `;
              }
              return {
                recorded: skippedTask,
                written: true,
                stale: false,
              };
            });
            const { recorded, written, stale } = yield* sql
              .withTransaction(skipRecord)
              .pipe(
                Effect.mapError((cause) =>
                  isScheduledTaskError(cause)
                    ? cause
                    : taskError("Could not record gate skip.", { taskId: active.id, cause }),
                ),
              );
            if (stale) {
              return yield* handleStaleGate(
                "The task was modified while the gate script was running.",
                recorded,
              );
            }
            if (written) yield* notifyChanged;
            return { task: recorded, threadId: null, dispatchFailed: false, gateSkipped: true };
          }

          const frameId = yield* random.randomBytes(6).pipe(
            Effect.map((bytes) => Buffer.from(bytes).toString("hex")),
            Effect.mapError((cause) => taskError("Could not generate frame id.", { cause })),
          );
          const formatted = formatPromptWithGateOutput(basePrompt, gateResult, frameId);
          if (formatted._tag === "too_long") {
            return yield* failGateBeforeDispatch(
              gateScript,
              formatted.message,
              gateResult.outputPreview ?? formatted.message,
            );
          }

          // Commit triggered gate state only with successful dispatch bookkeeping so a crash
          // or dispatch failure before completion does not advance state and lose the event.
          gateOutcome = {
            script: gateScript,
            outcome: gateResult.outcome,
            outputPreview: gateResult.outputPreview,
            stateUpdated: gateResult.stateUpdated,
            nextStateJson: gateResult.nextStateJson,
            expectedGateGeneration,
          };
          gateGuard = {
            createdAt: active.createdAt,
            updatedAt: active.updatedAt,
            projectId: active.projectId,
            gateScript,
            expectedGateGeneration,
          };
          prompt = formatted.prompt;
        }

        const markStarted =
          webhook === undefined
            ? markRunning(active.id, startedAtIso, undefined, gateGuard)
            : sql
                .withTransaction(
                  Effect.gen(function* () {
                    yield* markRunning(active.id, startedAtIso, webhook.deliveryId, gateGuard);
                    // Recovery must distinguish this delivery from other windows waiting on the
                    // same task and replay the persisted gate prompt and outcome after a crash.
                    yield* sql`
                      UPDATE scheduled_task_webhook_pending
                      SET state = 'running',
                          dispatch_prompt = ${prompt},
                          gate_outcome_json = ${
                            gateOutcome === null ? null : encodeRecordedGateOutcome(gateOutcome)
                          }
                      WHERE delivery_id = ${webhook.deliveryId}
                    `;
                    if (gateOutcome !== null) {
                      yield* sql`
                        UPDATE scheduled_task_webhook_deliveries
                        SET rendered_prompt = ${loggedWebhookPrompt(prompt)}
                        WHERE delivery_id = ${webhook.deliveryId}
                      `;
                    }
                  }),
                )
                .pipe(
                  Effect.mapError((cause) =>
                    isStaleGateTaskError(cause)
                      ? cause
                      : taskError("Could not start webhook run.", { taskId: task.id, cause }),
                  ),
                );
        const started = yield* Effect.result(markStarted);
        if (Result.isFailure(started)) {
          if (isStaleGateTaskError(started.failure)) {
            return yield* handleStaleGate(started.failure.reason, yield* findTask(active.id));
          }
          return yield* started.failure;
        }

        yield* notifyChanged;

        const fireKey =
          webhook === undefined
            ? directRunFireKey(active.id, startedAt, trigger)
            : `${active.id}:webhook:${webhook.deliveryId}`;
        const commandId = CommandId.make(`scheduled-task:${fireKey}`);
        const messageId = MessageId.make(`scheduled-task-message:${fireKey}`);
        const threadMode = scheduledTaskThreadMode(active);

        // A bound thread can move to another project (No project to a project) while
        // this fires. Follow it; one move needs at most two retries. Same ids replay safely.
        const sendBound = (
          threadId: ThreadId,
          projectId: ProjectId,
          retries: number,
        ): ReturnType<typeof threadManagement.sendToThread> =>
          threadManagement
            .sendToThread({
              projectId,
              commandId,
              threadId,
              messageId,
              scheduledTaskId: active.id,
              text: prompt,
              attachments: [],
              mode: "queue",
              ...(threadMode === "fresh_session" ? { freshContext: true } : {}),
              createdBy: active.createdBy,
              creationSource: active.creationSource,
            })
            .pipe(
              Effect.catchTags({
                ThreadManagementThreadNotFoundError: (error) =>
                  retries === 0
                    ? Effect.fail(error)
                    : threadManagement.getThreadShell(threadId).pipe(
                        Effect.orElseSucceed(() => null),
                        Effect.flatMap((shell) =>
                          shell === null || shell.projectId === projectId
                            ? Effect.fail(error)
                            : sendBound(threadId, shell.projectId, retries - 1),
                        ),
                      ),
              }),
            );

        // Capture defects and interrupts too so dispatch failures still reach markCompleted.
        const result =
          active.threadId === null
            ? yield* Effect.exit(
                resolveWorkspaceStrategy(active.projectId, active.workspaceStrategy).pipe(
                  Effect.flatMap((workspaceStrategy) =>
                    threadLaunch.launch({
                      commandId,
                      projectId: active.projectId,
                      title: active.title,
                      titleRenamed: true,
                      modelSelection: active.modelSelection,
                      runtimeMode: active.runtimeMode,
                      interactionMode: active.interactionMode,
                      workspaceStrategy,
                      initialMessage: {
                        messageId,
                        scheduledTaskId: active.id,
                        text: prompt,
                        attachments: [],
                      },
                      createdBy: active.createdBy,
                      creationSource: active.creationSource,
                    }),
                  ),
                  Effect.map((launched) => launched.threadId),
                  Effect.tap((threadId) =>
                    threadMode === "new_thread" ? Effect.void : bindThread(active, threadId),
                  ),
                ),
              )
            : yield* Effect.exit(
                // The stored selection only seeds fresh threads. A bound run
                // follows the thread's current provider, so it passes none.
                sendBound(ThreadId.make(active.threadId), active.projectId, 2).pipe(
                  Effect.as(ThreadId.make(active.threadId)),
                ),
              );

        const runSucceeded = result._tag === "Success";
        if (webhook !== undefined && runSucceeded) yield* Ref.set(webhook.dispatched, true);
        const completedAt = yield* localNow;
        const lastRunStatus = runSucceeded ? ("succeeded" as const) : ("failed" as const);
        const lastRunError = runSucceeded ? null : dispatchErrorMessage(result.cause);
        const threadId = runSucceeded ? result.value : null;
        const moved = result._tag === "Failure" && threadMovedAway(result.cause);
        // One transaction, so an edit cannot land between reading the schedule and
        // writing the next run computed from it. The origin is read first: it reads
        // files, and the transaction holds SQLite's writer lock.
        const origin = yield* readWebhookOrigin;
        const record = Effect.gen(function* () {
          const [row] = yield* getRows(task.id);
          const current = row === undefined ? null : yield* decodeRow(row, origin);
          const scheduleSource = current ?? task;
          // A save that pointed the task at another thread mid-run is not refused by this move.
          const movedOff = moved && scheduleSource.threadId === active.threadId;
          const matchedGateOutcome =
            gateOutcome !== null &&
            row !== undefined &&
            row.gate_script === gateOutcome.script &&
            row.gate_generation === gateOutcome.expectedGateGeneration
              ? gateOutcome
              : null;
          const completed: ScheduledTask = {
            ...scheduleSource,
            enabled: scheduleSource.enabled && !movedOff,
            updatedAt: iso(completedAt),
            lastRunAt: startedAtIso,
            nextRunAt: movedOff
              ? null
              : nextRunAfterRun({ ...scheduleSource, lastRunAt: startedAtIso }, completedAt),
            lastRunStatus,
            lastRunError,
            runCount: scheduleSource.runCount + 1,
            ...(matchedGateOutcome === null
              ? {}
              : {
                  lastGateOutcome: matchedGateOutcome.outcome,
                  lastGateOutputPreview: matchedGateOutcome.outputPreview,
                }),
          };
          if (current === null) return { recorded: completed, written: false };
          // startedAtIso in the guard ensures this writes only to the row this
          // run marked as running — a task deleted mid-run and recreated with
          // the same id (idempotent commandId replay) must not be stamped.
          const completion = markCompleted({
            id: task.id,
            completedAtIso: completed.updatedAt,
            nextRunAtIso: completed.nextRunAt,
            status: lastRunStatus,
            error: lastRunError,
            startedAtIso,
            disable: movedOff,
            pendingOutcome: threadId === null ? null : { threadId, messageId },
            gate: gateOutcome,
          });
          let written = false;
          if (webhook === undefined) written = yield* completion;
          else {
            const pending =
              yield* sql`SELECT 1 FROM scheduled_task_webhook_pending WHERE delivery_id = ${webhook.deliveryId}`;
            if (pending.length === 0) written = yield* completion;
            else {
              const counted =
                yield* sql`UPDATE scheduled_task_webhook_pending SET state = ${runSucceeded ? "completed" : "failed"}
                WHERE delivery_id = ${webhook.deliveryId} AND state NOT IN ('completed', 'failed') RETURNING delivery_id`;
              if (counted.length > 0) written = yield* completion;
            }
          }
          // A row recreated mid-run is not this run's, so report what is stored.
          return { recorded: written ? completed : current, written };
        });
        const { recorded, written } = yield* sql
          .withTransaction(record)
          .pipe(
            Effect.mapError((cause) =>
              isScheduledTaskError(cause)
                ? cause
                : taskError(
                    webhook === undefined
                      ? "Could not record schedule task run."
                      : "Could not record webhook completion.",
                    { taskId: task.id, cause },
                  ),
            ),
          );
        if (written) yield* notifyChanged;
        if (written && threadId !== null) {
          yield* watchRunOutcome(active.id, startedAtIso, threadId, messageId);
        }
        // The stored row can belong to a replacement, so report this dispatch separately.
        return { task: recorded, threadId, dispatchFailed: !runSucceeded, gateSkipped: false };
      }).pipe(
        Effect.onError((cause) =>
          releaseStuckRun(task, startedAtIso, errorMessage(cause), webhook?.deliveryId),
        ),
      );

      // Reserve and release as one bracket so an interrupt cannot leave the task marked busy.
      const result = yield* Effect.acquireUseRelease(
        Ref.modify(activeRuns, (active) => {
          if (active.has(task.id)) return [false, active] as const;
          const next = new Set(active);
          next.add(task.id);
          return [true, next] as const;
        }),
        (reserved) =>
          reserved
            ? run
            : trigger !== "scheduled"
              ? Effect.fail(taskError("Schedule task is already running.", { taskId: task.id }))
              : Effect.succeed({ task, threadId: null, dispatchFailed: false, gateSkipped: false }),
        (reserved) =>
          reserved
            ? Ref.update(activeRuns, (active) => {
                const next = new Set(active);
                next.delete(task.id);
                return next;
              })
            : Effect.void,
      );
      const deferred = yield* Ref.get(deferredDueGate);
      if (deferred !== undefined && deferDueGate !== undefined && slot !== undefined) {
        yield* deferDueGate(deferred, slot);
      }
      return result;
    });

    const rescheduleMissedRun = Effect.fn("ScheduledTaskService.rescheduleMissedRun")(function* (
      task: ScheduledTask,
      now: DateTime.DateTime,
      reason = "missed",
      runError?: string,
    ) {
      const next = nextRunAt(task, now);
      yield* Effect.logInfo("Skipping schedule task run", {
        taskId: task.id,
        reason,
        missedRunAt: task.nextRunAt,
        rescheduledTo: next,
      });
      // `task` can be a stale batch snapshot; a run or edit since then already moved the row on.
      const updated = yield* sql`
        UPDATE scheduled_tasks
        SET next_run_at = ${next},
            updated_at = ${iso(now)}
            ${
              runError === undefined
                ? sql``
                : sql`, last_run_status = CASE
                    WHEN last_run_status IS ${task.lastRunStatus} AND last_run_error IS ${task.lastRunError}
                    THEN 'failed' ELSE last_run_status END,
                  last_run_error = CASE
                    WHEN last_run_status IS ${task.lastRunStatus} AND last_run_error IS ${task.lastRunError}
                    THEN ${runError} ELSE last_run_error END`
            }
        WHERE task_id = ${task.id}
          AND next_run_at IS ${task.nextRunAt}
          AND last_run_at IS ${task.lastRunAt}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not reschedule missed schedule task run.", { taskId: task.id, cause }),
        ),
      );
      if (updated.length > 0) yield* notifyChanged;
    });

    const forkDueGatedTask = (task: ScheduledTask, slot: DateTime.DateTime) =>
      Effect.uninterruptible(
        Ref.modify(dueGateInFlight, (inFlight) =>
          inFlight.has(task.id)
            ? ([false, inFlight] as const)
            : ([true, new Set(inFlight).add(task.id)] as const),
        ).pipe(
          Effect.flatMap((reserved) => {
            if (!reserved) return Effect.void;
            const release = Ref.update(dueGateInFlight, (inFlight) => {
              const next = new Set(inFlight);
              next.delete(task.id);
              return next;
            }).pipe(Effect.andThen(dueTasks.invalidate));
            return runTask(task, "scheduled", undefined, slot).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Scheduled task run failed", { taskId: task.id, cause }),
              ),
              dueGateSemaphore.withPermits(1),
              Effect.interruptible,
              Effect.ensuring(release),
              Effect.withSpan("ScheduledTaskService.runGatedTask", { root: true }),
              Effect.forkIn(serviceScope),
              Effect.onError(() => release),
              Effect.asVoid,
            );
          }),
        ),
      );

    const runDueTasks = Effect.fn("ScheduledTaskService.runDueTasks", { attributes: routineSpan })(
      function* () {
        const now = yield* localNow;
        const nowMs = DateTime.toEpochMillis(now);
        if (yield* dueTasks.isIdle(nowMs)) return;
        const readVersion = yield* dueTasks.version;
        const inFlightIds = [...(yield* Ref.get(dueGateInFlight))];
        const [next] = yield* (
          inFlightIds.length === 0
            ? sql<{ next_run_at: string | null }>`
                SELECT MIN(next_run_at) AS next_run_at FROM scheduled_tasks
                WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'
              `
            : sql<{ next_run_at: string | null }>`
                SELECT MIN(next_run_at) AS next_run_at FROM scheduled_tasks
                WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'
                  AND task_id NOT IN ${sql.in(inFlightIds)}
              `
        ).pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
        );
        // Compare as text like listDueTasks: expanded years (`+011533-…`) sort first but parse far ahead.
        const nextRunAt = next?.next_run_at ?? null;
        if (nextRunAt === null || nextRunAt > iso(now)) {
          const nextDueAt =
            nextRunAt === null
              ? Option.some(Infinity)
              : DateTime.make(nextRunAt).pipe(Option.map(DateTime.toEpochMillis));
          if (Option.isSome(nextDueAt) && nextDueAt.value > nowMs) {
            yield* dueTasks.record(readVersion, nextDueAt.value, nowMs);
          }
          return;
        }
        const tasks = yield* listDueTasks(now, inFlightIds).pipe(
          Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
        );
        const due = tasks.flatMap((task) =>
          task.nextRunAt === null ? [] : [{ task, dueAt: DateTime.makeUnsafe(task.nextRunAt) }],
        );
        yield* Effect.forEach(
          due,
          ({ task, dueAt }) =>
            Effect.suspend(() => {
              // A missed slot does not skip a later one the server is back in time for.
              const slot = isMissedFixedTimeRun(task.schedule, dueAt, now)
                ? currentFixedTimeSlot(task.schedule, now)
                : dueAt;
              if (slot === null) {
                return rescheduleMissedRun(
                  task,
                  now,
                  "missed",
                  "Missed a scheduled run because the server was not running at that time.",
                );
              }
              return task.gateScript != null
                ? forkDueGatedTask(task, slot)
                : runTask(task, "scheduled", undefined, slot, true, forkDueGatedTask);
            }).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Scheduled task run failed", { taskId: task.id, cause }),
              ),
              // Not awaited: a dispatch that never returns would hold the scheduler's
              // permit and stop every other task. activeRuns keeps a task to one run.
              Effect.forkIn(serviceScope, { startImmediately: true }),
            ),
          { discard: true },
        );
      },
    );

    // Recover crash-left running rows that the due-task filter would otherwise skip forever.
    yield* Effect.gen(function* () {
      const rows = yield* selectAllRows();
      const stuck = rows.filter((row) => row.last_run_status === "running");
      if (stuck.length === 0) return;
      const now = yield* localNow;
      yield* Effect.forEach(
        stuck,
        (row) =>
          Effect.gen(function* () {
            const decoded = yield* Effect.result(decodeRow(row));
            if (Result.isSuccess(decoded)) {
              const task = decoded.success;
              const slot = task.enabled ? currentFixedTimeSlot(task.schedule, now) : null;
              const startedAt =
                task.lastRunAt === null ? Option.none() : DateTime.make(task.lastRunAt);
              const scheduledNext =
                task.nextRunAt === null ? Option.none() : DateTime.make(task.nextRunAt);
              // A slot still on time that came after the interrupted run started was never sent.
              const next =
                slot !== null &&
                Option.isSome(startedAt) &&
                DateTime.toEpochMillis(startedAt.value) < DateTime.toEpochMillis(slot)
                  ? iso(slot)
                  : nextRunAfterRun(task, now);
              // A one-time run, or a still-due fixed-time slot inside its grace period, commits
              // its dispatch with an accepted receipt; without one, run it again.
              const retryAt =
                next === null && task.enabled && task.schedule.type === "once"
                  ? DateTime.make(task.schedule.runAt)
                  : slot !== null &&
                      Option.isSome(startedAt) &&
                      DateTime.toEpochMillis(startedAt.value) >= DateTime.toEpochMillis(slot) &&
                      Option.isSome(scheduledNext) &&
                      DateTime.toEpochMillis(scheduledNext.value) <= DateTime.toEpochMillis(slot)
                    ? Option.some(slot)
                    : Option.none();
              const retry =
                Option.isSome(retryAt) &&
                Option.isSome(startedAt) &&
                (yield* sql`
                  SELECT 1 FROM orchestration_command_receipts
                  WHERE status = 'accepted' AND command_id IN ${sql.in(
                    ["scheduled", "manual"].map(
                      (trigger) =>
                        `scheduled-task:${directRunFireKey(task.id, startedAt.value, trigger)}`,
                    ),
                  )}
                `.pipe(
                  NodeSqliteClient.readOnly,
                  Effect.map((rows) => rows.length === 0),
                  Effect.orElseSucceed(() => false),
                ));
              yield* sql`
                UPDATE scheduled_tasks
                SET last_run_status = 'failed',
                    last_run_error = 'Run was interrupted by a server restart.',
                    next_run_at = ${retry && Option.isSome(retryAt) ? iso(retryAt.value) : next},
                    updated_at = ${iso(now)},
                    run_count = run_count + CASE WHEN ${retry ? 1 : 0} = 1 THEN 0 WHEN EXISTS (
                      SELECT 1 FROM scheduled_task_webhook_pending
                      WHERE task_id IS ${row.task_id} AND state = 'running'
                        AND delivery_id = scheduled_tasks.last_run_webhook_delivery_id
                    ) THEN 0 ELSE 1 END
                WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
              `;
              return;
            }
            yield* Effect.logWarning(
              "Recovering undecodable schedule task row without rescheduling",
              { taskId: row.task_id, cause: decoded.failure },
            );
            yield* sql`
              UPDATE scheduled_tasks
              SET last_run_status = 'failed',
                  last_run_error = 'Run was interrupted by a server restart.',
                  updated_at = ${iso(now)},
                  run_count = run_count + CASE WHEN EXISTS (
                    SELECT 1 FROM scheduled_task_webhook_pending
                    WHERE task_id IS ${row.task_id} AND state = 'running'
                        AND delivery_id = scheduled_tasks.last_run_webhook_delivery_id
                  ) THEN 0 ELSE 1 END
              WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
            `;
          }),
        { concurrency: 1, discard: true },
      );
      yield* notifyChanged;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not reset interrupted schedule task runs", { cause }),
      ),
    );

    // Resume outcome watches for turns a restart left unfinished.
    yield* sql<{
      task_id: ScheduledTaskId;
      last_run_at: string;
      pending_outcome_thread_id: ThreadId;
      pending_outcome_message_id: MessageId;
    }>`
      SELECT task_id, last_run_at, pending_outcome_thread_id, pending_outcome_message_id
      FROM scheduled_tasks
      WHERE pending_outcome_message_id IS NOT NULL AND last_run_at IS NOT NULL
    `.pipe(
      Effect.flatMap((rows) =>
        Effect.forEach(
          rows,
          (row) =>
            watchRunOutcome(
              row.task_id,
              row.last_run_at,
              row.pending_outcome_thread_id,
              row.pending_outcome_message_id,
            ),
          { discard: true },
        ),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Could not resume scheduled run outcome watches", { cause }),
      ),
    );

    yield* scheduler.register("scheduled-tasks", runDueTasks());

    const list: ScheduledTaskService["Service"]["list"] = () =>
      listRows().pipe(
        Effect.map((tasks) => ({
          tasks,
          timeZone: DateTime.zoneToString(DateTime.zoneMakeLocal()),
        })),
        Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
      );

    const subscribeList: ScheduledTaskService["Service"]["subscribeList"] = () =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Subscribe before reading to buffer concurrent changes.
          const subscription = yield* PubSub.subscribe(changesPubSub);
          return Stream.concat(
            Stream.fromEffect(list()),
            Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list())),
          );
        }),
      );

    const requireDestinationThread = Effect.fn("ScheduledTaskService.requireDestinationThread")(
      function* (threadId: ThreadId, projectId: ProjectId, taskId: ScheduledTaskId) {
        const thread = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(
            Effect.mapError((cause) =>
              taskError("Could not read the destination thread.", { taskId, cause }),
            ),
          );
        if (thread === null || thread.deletedAt !== null) {
          return yield* taskError("That thread no longer exists.", { taskId });
        }
        if (thread.archivedAt !== null) {
          return yield* taskError(
            "That thread is archived. Unarchive it or pick another destination.",
            { taskId },
          );
        }
        if (thread.projectId !== projectId) {
          return yield* taskError("That thread belongs to a different project.", { taskId });
        }
      },
    );

    const upsert: ScheduledTaskService["Service"]["upsert"] = Effect.fn(
      "ScheduledTaskService.upsert",
    )(function* (
      input: ScheduledTaskUpsertInput,
      options?: { readonly canOperateTerminal?: boolean },
    ) {
      const canOperateTerminal = options?.canOperateTerminal ?? true;
      // A webhook task the policy blocks can still be edited while it is off.
      if (input.enabled && input.schedule.type === "webhook" && webhookPolicyBlock !== undefined) {
        return yield* taskError(
          webhookPolicyBlock,
          input.id === undefined ? {} : { taskId: input.id },
        );
      }
      const now = yield* localNow;
      const uuid =
        input.commandId === undefined
          ? yield* random
              .uuidV4()
              .pipe(
                Effect.mapError((cause) =>
                  taskError("Could not generate schedule task id.", { cause }),
                ),
              )
          : null;
      const id =
        input.id ??
        (input.commandId
          ? scheduledTaskIdForCommand(input.commandId)
          : ScheduledTaskId.make(`scheduled-task:${uuid}`));
      // Look up by the *resolved* id so idempotent creates (commandId replays)
      // keep their run history, and so real load failures propagate instead
      // of silently resetting an existing row.
      const existingTask = yield* findTask(id);
      const effectiveGateScript =
        input.gateScript === undefined ? (existingTask?.gateScript ?? null) : input.gateScript;
      if (!canOperateTerminal && effectiveGateScript !== null) {
        return yield* rpcAuthorizationError(AuthTerminalOperateScope);
      }
      const threadMode = resolveThreadMode(input, existingTask);
      const keptThreadId =
        input.threadId ?? (input.unbindThread === true ? null : (existingTask?.threadId ?? null));
      // A bound thread belongs to its project, so moving the task leaves it for a new one.
      const movedOffThread =
        existingTask !== null &&
        existingTask.projectId !== input.projectId &&
        keptThreadId === existingTask.threadId;
      const threadId = threadMode === "new_thread" || movedOffThread ? null : keptThreadId;
      // An unchanged destination is not rechecked, so a task on an archived thread stays editable.
      if (threadId !== null && threadId !== existingTask?.threadId) {
        yield* requireDestinationThread(threadId, input.projectId, id);
      }
      // Refused on save rather than at run time; a disabled task can still be saved, so one
      // stored above the ceiling can be turned off before its mode is lowered. A task bound to a
      // thread runs in that thread's mode, which the orchestrator checks instead. Checked before
      // the save consumes a webhook secret.
      const modeDenial =
        input.enabled && threadId === null
          ? managedRuntimeModeDenial(managedPolicy.summary, input.runtimeMode)
          : undefined;
      if (modeDenial !== undefined) return yield* taskError(modeDenial, { taskId: id });
      const gateDenial =
        gateScriptDenial({
          gateScript: effectiveGateScript,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
        }) ?? (effectiveGateScript !== null ? yield* boundThreadGateDenial(threadId) : undefined);
      if (gateDenial !== undefined) return yield* taskError(gateDenial, { taskId: id });
      // Keep the existing next_run_at when the schedule itself is untouched:
      // editing a title or prompt must not postpone (or resurrect) a due
      // run — only schedule/enabled changes restart the clock.
      const schedule: ScheduledTask["schedule"] =
        input.schedule.type === "webhook"
          ? {
              type: "webhook",
              signature:
                input.schedule.signature == null
                  ? null
                  : {
                      header: input.schedule.signature.header.toLowerCase(),
                      encoding: input.schedule.signature.encoding,
                      prefix: input.schedule.signature.prefix,
                    },
              maxDeliveryAgeMinutes: input.schedule.maxDeliveryAgeMinutes ?? null,
              ...(input.schedule.dedupe === undefined
                ? existingTask?.schedule.type === "webhook" &&
                  existingTask.schedule.dedupe !== undefined
                  ? { dedupe: existingTask.schedule.dedupe }
                  : {}
                : { dedupe: input.schedule.dedupe }),
              ...webhookFilters(
                // Omitted keeps the stored filters, so a client that predates
                // them can re-save a task without clearing them.
                input.schedule.filters ??
                  (existingTask?.schedule.type === "webhook"
                    ? existingTask.schedule.filters
                    : undefined),
              ),
            }
          : input.schedule.type === "once"
            ? { type: "once", runAt: iso(DateTime.makeUnsafe(input.schedule.runAt)) }
            : input.schedule;
      const webhook =
        input.schedule.type === "webhook"
          ? yield* Effect.gen(function* () {
              const existing = existingTask === null ? null : yield* findWebhookCredentials(id);
              const token = existing?.token ?? (yield* newWebhookToken);
              const signature = input.schedule.type === "webhook" ? input.schedule.signature : null;
              // A secretRef is a value the user entered for an agent; this
              // save consumes it, so it cannot be used again. A replay of a
              // save that already used it keeps the secret that save stored.
              const replay = input.commandId !== undefined && existing?.secret != null;
              const fromRef =
                signature?.secretRef === undefined
                  ? undefined
                  : yield* secretRequests
                      .consume({ ref: signature.secretRef, projectId: input.projectId })
                      .pipe(
                        Effect.catch((error) =>
                          replay
                            ? Effect.void
                            : Effect.fail(taskError(error.message, { taskId: id })),
                        ),
                      );
              // A ref, when given, is the only source: a plain secret sent
              // alongside it must not replace what a replayed save stored.
              const provided = signature?.secretRef === undefined ? signature?.secret : fromRef;
              const secret = signature == null ? null : (provided ?? existing?.secret ?? null);
              const secretChanged =
                signature == null || provided !== undefined || existing === null;
              if (signature != null && secret === null) {
                return yield* taskError("A webhook signature check needs a signing secret.", {
                  taskId: id,
                });
              }
              return { token, secret, secretChanged };
            })
          : { token: null, secret: null, secretChanged: true };
      const workspaceStrategy = yield* resolveWorkspaceStrategy(
        input.projectId,
        input.workspaceStrategy,
      );
      const scheduleUnchanged =
        existingTask !== null &&
        existingTask.enabled === input.enabled &&
        isSameSchedule(existingTask.schedule, schedule);
      if (!scheduleUnchanged)
        yield* requireFutureOnce({ enabled: input.enabled, schedule }, now, id);
      const task: ScheduledTask = {
        id,
        title: input.title,
        prompt: input.prompt,
        enabled: input.enabled,
        schedule,
        projectId: input.projectId,
        threadId,
        threadMode,
        workspaceStrategy,
        modelSelection: input.modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        createdBy: existingTask?.createdBy ?? input.createdBy ?? "user",
        creationSource: input.creationSource ?? "web",
        createdAt: existingTask?.createdAt ?? iso(now),
        updatedAt: iso(now),
        nextRunAt: scheduleUnchanged
          ? existingTask.nextRunAt
          : nextRunAt({ enabled: input.enabled, schedule }, now),
        lastRunAt: existingTask?.lastRunAt ?? null,
        lastRunStatus: existingTask?.lastRunStatus ?? "never",
        lastRunError: existingTask?.lastRunError ?? null,
        runCount: existingTask?.runCount ?? 0,
        gateScript: effectiveGateScript,
        gateTimeoutSeconds:
          effectiveGateScript === null
            ? null
            : input.gateTimeoutSeconds === undefined
              ? (existingTask?.gateTimeoutSeconds ?? null)
              : input.gateTimeoutSeconds,
        lastGateOutcome:
          effectiveGateScript === null ? null : (existingTask?.lastGateOutcome ?? null),
        lastGateOutputPreview:
          effectiveGateScript === null ? null : (existingTask?.lastGateOutputPreview ?? null),
        gateSkippedCount: effectiveGateScript === null ? 0 : (existingTask?.gateSkippedCount ?? 0),
      };
      const writeTask = saveTask(
        task,
        input.requireExisting === true,
        scheduleUnchanged ? existingTask.schedule : null,
        threadId === null && input.unbindThread === true ? (existingTask?.threadId ?? null) : null,
        webhook,
      );
      if (!canOperateTerminal && input.gateScript === undefined) {
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const [current] = yield* sql<{ readonly gate_script: string | null }>`
                SELECT gate_script FROM scheduled_tasks WHERE task_id = ${id}
              `;
              if (current !== undefined && current.gate_script !== null) {
                return yield* rpcAuthorizationError(AuthTerminalOperateScope);
              }
              yield* writeTask;
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              isScheduledTaskError(cause) || isEnvironmentAuthorizationError(cause)
                ? cause
                : taskError("Could not save schedule task.", { taskId: id, cause }),
            ),
          );
      } else {
        yield* writeTask;
      }
      yield* notifyChanged;
      return { task: (yield* findTask(id)) ?? task };
    });

    const setEnabled: ScheduledTaskService["Service"]["setEnabled"] = Effect.fn(
      "ScheduledTaskService.setEnabled",
    )(function* (
      input: ScheduledTaskSetEnabledInput,
      options?: { readonly canOperateTerminal?: boolean },
    ) {
      const existing = yield* loadTask(input.id);
      const canOperateTerminal = options?.canOperateTerminal ?? true;
      if (!canOperateTerminal && input.enabled && existing.gateScript != null) {
        return yield* rpcAuthorizationError(AuthTerminalOperateScope);
      }
      if (existing.enabled === input.enabled) return { task: existing };
      if (
        input.enabled &&
        existing.schedule.type === "webhook" &&
        webhookPolicyBlock !== undefined
      ) {
        return yield* taskError(webhookPolicyBlock, { taskId: input.id });
      }
      const modeDenial =
        input.enabled && existing.threadId === null
          ? managedRuntimeModeDenial(managedPolicy.summary, existing.runtimeMode)
          : undefined;
      if (modeDenial !== undefined) {
        return yield* taskError(modeDenial, { taskId: input.id });
      }
      const gateDenial = input.enabled
        ? (gateScriptDenial(existing) ??
          (existing.gateScript != null
            ? yield* boundThreadGateDenial(existing.threadId)
            : undefined))
        : undefined;
      if (gateDenial !== undefined) {
        return yield* taskError(gateDenial, { taskId: input.id });
      }
      const now = yield* localNow;
      yield* requireFutureOnce(
        { enabled: input.enabled, schedule: existing.schedule },
        now,
        input.id,
      );
      const next = nextRunAt({ enabled: input.enabled, schedule: existing.schedule }, now);
      // RETURNING so a task deleted between the load and this UPDATE is a
      // visible not-found error, not a false success.
      const updated = yield* !canOperateTerminal && input.enabled
        ? sql
            .withTransaction(
              Effect.gen(function* () {
                const [current] = yield* sql<{ readonly gate_script: string | null }>`
                    SELECT gate_script FROM scheduled_tasks WHERE task_id = ${input.id}
                  `;
                if (current === undefined) {
                  return yield* taskError("Schedule task not found.", { taskId: input.id });
                }
                if (current.gate_script !== null) {
                  return yield* rpcAuthorizationError(AuthTerminalOperateScope);
                }
                return yield* sql<{ task_id: string }>`
                    UPDATE scheduled_tasks
                    SET enabled = 1,
                        next_run_at = ${next},
                        updated_at = ${iso(now)}
                    WHERE task_id = ${input.id}
                      AND gate_script IS NULL
                    RETURNING task_id
                  `;
              }),
            )
            .pipe(
              Effect.mapError((cause) =>
                isScheduledTaskError(cause) || isEnvironmentAuthorizationError(cause)
                  ? cause
                  : taskError("Could not update schedule task.", { taskId: input.id, cause }),
              ),
            )
        : sql<{ task_id: string }>`
              UPDATE scheduled_tasks
              SET enabled = ${input.enabled ? 1 : 0},
                  next_run_at = ${next},
                  updated_at = ${iso(now)}
              WHERE task_id = ${input.id}
              RETURNING task_id
            `.pipe(
            Effect.mapError((cause) =>
              taskError("Could not update schedule task.", { taskId: input.id, cause }),
            ),
          );
      if (updated.length === 0) {
        return yield* taskError("Schedule task not found.", { taskId: input.id });
      }
      yield* notifyChanged;
      return {
        task: { ...existing, enabled: input.enabled, nextRunAt: next, updatedAt: iso(now) },
      };
    });

    const forgetWebhookTask = (id: ScheduledTaskId) =>
      Effect.all(
        [
          Ref.update(webhookRateWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookRejectedRateWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookDedupeLogWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookFilteredLogWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookPermits, (permits) => {
            const next = new Map(permits);
            next.delete(id);
            return next;
          }),
        ],
        { discard: true },
      );

    const deleteTask: ScheduledTaskService["Service"]["delete"] = (input) =>
      deleteRow(input.id).pipe(
        Effect.andThen(forgetWebhookTask(input.id)),
        Effect.andThen(notifyChanged),
        Effect.as({ id: input.id }),
      );

    const deleteForThread = Effect.fn("ScheduledTaskService.deleteForThread")(function* (
      threadId: ThreadId,
    ) {
      // Check the current binding in the transaction: an automation may have
      // been unbound or moved since thread deletion queued this cleanup.
      const removed = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
            DELETE FROM scheduled_task_webhook_deliveries
            WHERE task_id IN (SELECT task_id FROM scheduled_tasks WHERE thread_id = ${threadId})
          `;
            return yield* sql<{ task_id: ScheduledTaskId }>`
            DELETE FROM scheduled_tasks WHERE thread_id = ${threadId} RETURNING task_id
          `;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not delete thread's schedule tasks.", { cause }),
          ),
        );
      yield* Effect.forEach(removed, ({ task_id }) => forgetWebhookTask(task_id), {
        discard: true,
      });
      if (removed.length > 0) yield* notifyChanged;
    });

    const moveThreadTasks: ScheduledTaskService["Service"]["moveThreadTasks"] = Effect.fn(
      "ScheduledTaskService.moveThreadTasks",
    )(function* (input) {
      if (input.threadIds.length === 0) return;
      const moved = yield* sql<{ task_id: ScheduledTaskId }>`
        UPDATE scheduled_tasks SET project_id = ${input.projectId}
        WHERE project_id != ${input.projectId} AND thread_id IN ${sql.in(input.threadIds)}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not move the thread's schedule tasks.", { cause }),
        ),
      );
      if (moved.length > 0) yield* notifyChanged;
    });

    const runNow: ScheduledTaskService["Service"]["runNow"] = Effect.fn(
      "ScheduledTaskService.runNow",
    )(function* (
      input: ScheduledTaskRunNowInput,
      options?: { readonly canOperateTerminal?: boolean },
    ) {
      const task = yield* loadTask(input.id);
      const canOperateTerminal = options?.canOperateTerminal ?? true;
      if (!canOperateTerminal && task.gateScript != null) {
        return yield* rpcAuthorizationError(AuthTerminalOperateScope);
      }
      if (task.schedule.type === "webhook") {
        return yield* taskError("Webhook tasks run when their URL receives a request.", {
          taskId: input.id,
        });
      }
      const gateDenial =
        gateScriptDenial(task) ??
        (task.gateScript != null ? yield* boundThreadGateDenial(task.threadId) : undefined);
      if (gateDenial !== undefined) {
        return yield* taskError(gateDenial, { taskId: input.id });
      }
      return yield* runTask(task, "manual", undefined, undefined, canOperateTerminal).pipe(
        Effect.mapError((cause) =>
          isScheduledTaskError(cause) || isEnvironmentAuthorizationError(cause)
            ? cause
            : taskError("Could not run schedule task.", { taskId: input.id, cause }),
        ),
      );
    });

    const rotateWebhookToken: ScheduledTaskService["Service"]["rotateWebhookToken"] = Effect.fn(
      "ScheduledTaskService.rotateWebhookToken",
    )(function* (input) {
      const task = yield* loadTask(input.id);
      if (task.schedule.type !== "webhook") {
        return yield* taskError("Only webhook tasks have a URL token.", { taskId: input.id });
      }
      const token = yield* newWebhookToken;
      const now = yield* localNow;
      // Matching created_at keeps a rotation from landing on a task deleted
      // and recreated under the same id since it was loaded.
      const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET webhook_token = ${token}, updated_at = ${iso(now)}
          WHERE task_id = ${input.id} AND created_at = ${task.createdAt}
          RETURNING task_id
        `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not rotate webhook token.", { taskId: input.id, cause }),
        ),
      );
      if (updated.length === 0) {
        return yield* taskError("Schedule task was deleted or replaced.", { taskId: input.id });
      }
      yield* notifyChanged;
      return { task: yield* loadTask(input.id) };
    });

    const deliveryHeaders = (row: WebhookDeliveryRow): Readonly<Record<string, string>> =>
      Option.getOrElse(decodeHeadersJson(row.headers_json), () => ({}));
    const decodeDeliverySummary = (row: WebhookDeliveryRow) => ({
      id: ScheduledTaskWebhookDeliveryId.make(row.delivery_id),
      taskId: ScheduledTaskId.make(row.task_id),
      receivedAt: row.received_at,
      method: row.method,
      contentType: deliveryHeaders(row)["content-type"] ?? null,
      bodyBytes: row.body_bytes,
      outcome: row.outcome as ScheduledTaskWebhookDeliveryOutcome,
      signatureVerified: row.signature_verified === 1,
      pendingWindow: row.outcome === "accepted" && row.pending_window === 1,
      missingFields: Option.getOrElse(decodeMissingFieldsJson(row.missing_fields_json), () => []),
      error: row.error,
    });

    const listWebhookDeliveries: ScheduledTaskService["Service"]["listWebhookDeliveries"] = (
      input,
    ) =>
      sql<WebhookDeliveryRow>`
        SELECT d.*, EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
          WHERE p.delivery_id = d.delivery_id AND p.state IN ('pending', 'dispatching')) AS pending_window
        FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id}
        ORDER BY received_at DESC, rowid DESC
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => ({
          deliveries: rows
            .filter(
              (row) => input.acceptAnyOutcome === true || LEGACY_DELIVERY_OUTCOMES.has(row.outcome),
            )
            .map(decodeDeliverySummary),
        })),
        Effect.mapError((cause) =>
          taskError("Could not list webhook deliveries.", { taskId: input.id, cause }),
        ),
      );

    const getWebhookDelivery: ScheduledTaskService["Service"]["getWebhookDelivery"] = Effect.fn(
      "ScheduledTaskService.getWebhookDelivery",
    )(function* (input) {
      const rows = yield* sql<WebhookDeliveryRow>`
          SELECT d.*, EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
            WHERE p.delivery_id = d.delivery_id AND p.state IN ('pending', 'dispatching')) AS pending_window
          FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id} AND delivery_id = ${input.deliveryId}
        `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) =>
          taskError("Could not load webhook delivery.", { taskId: input.id, cause }),
        ),
      );
      const row = rows[0];
      if (
        row === undefined ||
        (input.acceptAnyOutcome !== true && !LEGACY_DELIVERY_OUTCOMES.has(row.outcome))
      ) {
        return yield* taskError("Webhook delivery not found.", { taskId: input.id });
      }
      return {
        delivery: {
          ...decodeDeliverySummary(row),
          query: row.query,
          headers: deliveryHeaders(row),
          body: row.body,
          bodyTruncated: row.body_truncated === 1,
          renderedPrompt: row.rendered_prompt,
        },
      };
    });

    const deliveryRequestBody = (request: WebhookTriggerRequest) => {
      const truncated = request.body.byteLength > WEBHOOK_DELIVERY_LOG_BODY_LIMIT;
      return {
        truncated,
        // Streaming decode drops a character the byte limit split, instead of ending in U+FFFD.
        body: truncated
          ? new TextDecoder().decode(request.body.subarray(0, WEBHOOK_DELIVERY_LOG_BODY_LIMIT), {
              stream: true,
            })
          : request.bodyText,
      };
    };
    const replaceDeliveryRequest = (deliveryId: string, request: WebhookTriggerRequest) => {
      const logged = deliveryRequestBody(request);
      return sql`UPDATE scheduled_task_webhook_deliveries SET
        method = ${request.method}, query = ${redactQuery(request.query)},
        headers_json = ${encodeHeadersJson(redactHeaders(request.headers))}, body = ${logged.body},
        body_bytes = ${request.body.byteLength}, body_truncated = ${logged.truncated ? 1 : 0}
        WHERE delivery_id = ${deliveryId}`.pipe(Effect.asVoid, Effect.mapError(dedupeError));
    };

    // Each suppression bucket retains its own rows, never real run history.
    const deliveryBucket = (outcome: string, error: string | undefined) =>
      outcome === "filtered"
        ? "filtered"
        : outcome === "duplicate" ||
            outcome === "coalesced" ||
            outcome === "rate_limited" ||
            error === PROMPT_TOO_LONG
          ? "dedupe"
          : "main";
    const pruneDeliveries = (
      taskId: string,
      retentionBucket: ReturnType<typeof deliveryBucket>,
    ) => {
      const rowBucket = sql.literal(`CASE WHEN outcome = 'filtered' THEN 'filtered'
        WHEN outcome IN ('duplicate', 'coalesced', 'rate_limited') OR error = 'The filled-in prompt is too long.' THEN 'dedupe'
        ELSE 'main' END`);
      return sql`
        DELETE FROM scheduled_task_webhook_deliveries
        WHERE task_id = ${taskId} AND ${rowBucket} = ${retentionBucket}
          AND delivery_id NOT IN (
            SELECT delivery_id FROM scheduled_task_webhook_deliveries
            WHERE task_id = ${taskId} AND ${rowBucket} = ${retentionBucket}
            ORDER BY received_at DESC, rowid DESC
            LIMIT ${retentionBucket === "main" ? WEBHOOK_DELIVERY_RETENTION : retentionBucket === "filtered" ? WEBHOOK_FILTERED_DELIVERY_RETENTION : WEBHOOK_DEDUPE_DELIVERY_RETENTION}
          )
      `;
    };

    const recordDelivery = (input: {
      readonly id: string;
      readonly taskId: ScheduledTaskId;
      readonly receivedAt: string;
      readonly request: WebhookTriggerRequest;
      readonly outcome: ScheduledTaskWebhookDeliveryOutcome;
      readonly signatureVerified: boolean;
      readonly missing: ReadonlyArray<string>;
      readonly renderedPrompt: string | null;
      readonly error?: string;
    }) => {
      const { truncated, body: loggedBody } = deliveryRequestBody(input.request);
      return sql
        .withTransaction(
          Effect.gen(function* () {
            // Require the task to exist so deletes cannot leave deliveries for a recreated task.
            yield* sql`
              INSERT INTO scheduled_task_webhook_deliveries (
                delivery_id, task_id, received_at, method, query, headers_json, body,
                body_bytes, body_truncated, outcome, signature_verified,
                missing_fields_json, rendered_prompt, error
              )
              SELECT
                ${input.id}, ${input.taskId}, ${input.receivedAt}, ${input.request.method},
                ${redactQuery(input.request.query)},
                ${encodeHeadersJson(redactHeaders(input.request.headers))},
                ${loggedBody},
                ${input.request.body.byteLength}, ${truncated ? 1 : 0}, ${input.outcome},
                ${input.signatureVerified ? 1 : 0}, ${encodeMissingFieldsJson(input.missing)},
                ${input.renderedPrompt === null ? null : loggedWebhookPrompt(input.renderedPrompt)},
                ${input.error ?? null}
              WHERE EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${input.taskId})
              -- A held request retried after a rate limit reuses its relay
              -- delivery id; the newer attempt replaces the logged one.
              ON CONFLICT (delivery_id) DO UPDATE SET
                outcome = excluded.outcome,
                signature_verified = excluded.signature_verified,
                missing_fields_json = excluded.missing_fields_json,
                rendered_prompt = excluded.rendered_prompt,
                error = excluded.error
            `;
            yield* pruneDeliveries(input.taskId, deliveryBucket(input.outcome, input.error));
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not record webhook delivery.", { taskId: input.taskId, cause }),
          ),
        );
    };

    const markDeliveryOutcome = (
      deliveryId: string,
      outcome: "dispatch_failed" | "filtered",
      message: string,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const [updated] = yield* sql<{ task_id: string }>`
              UPDATE scheduled_task_webhook_deliveries
              SET outcome = ${outcome}, error = ${message}
              WHERE delivery_id = ${deliveryId}
              RETURNING task_id
            `;
            // An oversized prompt or gate skip moves the row into its retention bucket.
            if (updated !== undefined)
              yield* pruneDeliveries(updated.task_id, deliveryBucket(outcome, message));
          }),
        )
        .pipe(Effect.ignore);

    const markDeliveryFailed = (deliveryId: string, message: string) =>
      markDeliveryOutcome(deliveryId, "dispatch_failed", message);

    /** Sliding one-minute window for deliveries that can start work. */
    const takeRateSlot = (
      id: ScheduledTaskId,
      nowMs: number,
      rateWindows = webhookRateWindows,
      reservation = { at: nowMs },
    ) =>
      Ref.modify(
        rateWindows,
        (
          windows,
        ): readonly [
          "allowed" | "first_rejected" | "rejected",
          ReadonlyMap<ScheduledTaskId, RateWindow>,
        ] => {
          const current = windows.get(id);
          const recent = (current?.accepted ?? []).filter((entry) => nowMs - entry.at < 60_000);
          if (recent.length >= WEBHOOK_RATE_LIMIT_PER_MINUTE) {
            const first = current?.rejectedLogged !== true;
            return [
              first ? "first_rejected" : "rejected",
              new Map(windows).set(id, { accepted: recent, rejectedLogged: true }),
            ];
          }
          return [
            "allowed",
            new Map(windows).set(id, { accepted: [...recent, reservation], rejectedLogged: false }),
          ];
        },
      );

    const takeDedupeLogSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(webhookDedupeLogWindows, (windows) => {
        const recent = (windows.get(id) ?? []).filter((at) => nowMs - at < 60_000);
        return recent.length >= WEBHOOK_DEDUPE_LOG_PER_MINUTE
          ? ([false, windows] as const)
          : ([true, new Map(windows).set(id, [...recent, nowMs])] as const);
      });
    const releaseReplay = (deliveryId: string) =>
      releaseWebhookReplay(deliveryId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(dedupeError),
      );
    /** Sliding one-minute window of filtered requests written to the delivery log. */
    const takeFilteredLogSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(
        webhookFilteredLogWindows,
        (windows): readonly [boolean, ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>] => {
          const recent = (windows.get(id) ?? []).filter((at) => nowMs - at < 60_000);
          return recent.length >= WEBHOOK_FILTERED_LOG_PER_MINUTE
            ? [false, windows]
            : [true, new Map(windows).set(id, [...recent, nowMs])];
        },
      );

    const webhookPermit = Effect.fn("ScheduledTaskService.webhookPermit")(function* (
      id: ScheduledTaskId,
    ) {
      const existing = (yield* Ref.get(webhookPermits)).get(id);
      if (existing !== undefined) return existing;
      const created = yield* Semaphore.make(1);
      return yield* Ref.modify(webhookPermits, (permits) => {
        const raced = permits.get(id);
        return raced === undefined
          ? [created, new Map(permits).set(id, created)]
          : [raced, permits];
      });
    });

    const releaseFailedDelivery = Effect.fn("ScheduledTaskService.releaseFailedDelivery")(
      function* (deliveryId: string) {
        yield* releaseReplay(deliveryId);
        yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id IN (
          SELECT substr(value, ${"delivery:relay:".length + 1}) FROM scheduled_task_webhook_pending, json_each(delivery_ids_json)
          WHERE delivery_id = ${deliveryId} AND value LIKE 'delivery:relay:%'
        )`.pipe(Effect.mapError(dedupeError));
        if (deliveryId.startsWith("delivery:relay:"))
          yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id = ${deliveryId.slice("delivery:relay:".length)}`.pipe(
            Effect.mapError(dedupeError),
          );
      },
      (effect) => sql.withTransaction(effect).pipe(Effect.mapError(dedupeError)),
    );

    const runWebhookDelivery = Effect.fn("ScheduledTaskService.runWebhookDelivery")(function* (
      task: ScheduledTask,
      deliveryId: string,
      prompt: string,
      options?: {
        readonly skipGate?: boolean | undefined;
        readonly recoveredGateOutcome?: RecordedGateOutcome | null | undefined;
      },
    ) {
      const runOutcome = (outcome: "started" | "skipped" | "failed") =>
        Effect.all([
          Effect.annotateCurrentSpan({ "scheduled_task.webhook.run_outcome": outcome }),
          Metrics.increment(Metrics.webhookRunsTotal, { outcome }),
        ]);
      const dispatched = yield* Ref.make(false);
      return yield* runTask(task, "webhook", {
        deliveryId,
        prompt,
        dispatched,
        ...(options?.skipGate ? { skipGate: true } : {}),
        ...(options?.recoveredGateOutcome !== undefined
          ? { recoveredGateOutcome: options.recoveredGateOutcome }
          : {}),
      }).pipe(
        Effect.flatMap(({ dispatchFailed, gateSkipped }) =>
          gateSkipped
            ? runOutcome("skipped").pipe(
                Effect.andThen(
                  markDeliveryOutcome(deliveryId, "filtered", "Skipped by gate script."),
                ),
              )
            : dispatchFailed
              ? runOutcome("failed").pipe(
                  Effect.andThen(markDeliveryFailed(deliveryId, "The run failed to start.")),
                  Effect.andThen(releaseFailedDelivery(deliveryId)),
                )
              : runOutcome("started"),
        ),
        Effect.catchTags({
          WebhookDeliverySkipped: (skipped) =>
            runOutcome("skipped").pipe(
              Effect.andThen(markDeliveryFailed(deliveryId, skipped.reason)),
              Effect.andThen(releaseFailedDelivery(deliveryId)),
            ),
        }),
        Effect.as(true),
        // Dispatch success owns the replay key even if later bookkeeping fails.
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const started = yield* Ref.get(dispatched);
            yield* Effect.logWarning("Webhook dispatch failed", { taskId: task.id, cause });
            yield* runOutcome(started ? "started" : "failed");
            yield* markDeliveryFailed(
              deliveryId,
              started
                ? "The run started, but completion could not be recorded."
                : "The run failed to start.",
            );
            if (!started) {
              yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const counted =
                      yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'failed'
                WHERE delivery_id = ${deliveryId} AND state = 'running' RETURNING delivery_id`;
                    if (counted.length > 0)
                      yield* sql`UPDATE scheduled_tasks SET run_count = run_count + 1
                WHERE task_id = ${task.id} AND created_at = ${task.createdAt}`;
                  }),
                )
                .pipe(Effect.mapError(dedupeError));
              yield* releaseFailedDelivery(deliveryId);
            }
            // Pending windows retry the same command id to finish bookkeeping.
            return !started;
          }),
        ),
      );
    });

    // Delivery attributes belong to the enclosing triggerWebhook span.
    const observeDelivery = Effect.fnUntraced(function* (
      request: WebhookTriggerRequest,
      outcome: WebhookDeliveryOutcome,
      receivedAt: DateTime.DateTime | undefined,
      now: DateTime.DateTime | undefined,
    ) {
      const source = request.relayDeliveryId === undefined ? "direct" : "relay";
      yield* Effect.annotateCurrentSpan({
        "scheduled_task.webhook.outcome": outcome,
        "scheduled_task.webhook.source": source,
      });
      yield* Metrics.increment(Metrics.webhookDeliveriesTotal, { outcome, source });
      if (request.receivedAt !== undefined && receivedAt !== undefined && now !== undefined) {
        const heldMs = Math.max(
          0,
          DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt),
        );
        yield* Effect.annotateCurrentSpan({ "scheduled_task.webhook.held_ms": heldMs });
        yield* Metric.update(Metrics.webhookHeldDelay, Duration.millis(heldMs));
      }
    });

    const triggerWebhook: ScheduledTaskService["Service"]["triggerWebhook"] = (request) =>
      triggerWebhookUnobserved(request).pipe(
        // Accepted deliveries may have queued a coalescing window.
        Effect.ensuring(pendingWebhooks.invalidate),
        Effect.tapError(() => observeDelivery(request, "error", undefined, undefined)),
        Metrics.withMetrics({ timer: Metrics.webhookDeliveryDuration }),
        Effect.withSpan("ScheduledTaskService.triggerWebhook", {
          attributes: {
            "scheduled_task.webhook.method": request.method,
            "scheduled_task.webhook.body_bytes": request.body.byteLength,
            "scheduled_task.webhook.source":
              request.relayDeliveryId === undefined ? "direct" : "relay",
          },
        }),
      );

    // triggerWebhook owns the operation span and its task-id annotation.
    const triggerWebhookUnobserved = Effect.fnUntraced(function* (request: WebhookTriggerRequest) {
      // Refused before any lookup or log, so a blocked hook neither runs nor records a delivery.
      if (webhookPolicyBlock !== undefined) {
        return yield* observeDelivery(request, "blocked_by_policy", undefined, undefined).pipe(
          Effect.as({ _tag: "blocked_by_policy" as const }),
        );
      }
      const taskId = decodeTaskId(request.hookId);
      const notFound = observeDelivery(request, "not_found", undefined, undefined).pipe(
        Effect.as({ _tag: "not_found" as const }),
      );
      if (Option.isNone(taskId)) return yield* notFound;
      const rows = yield* getRows(taskId.value).pipe(
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: taskId.value, cause }),
        ),
      );
      const row = rows[0];
      // A wrong token is indistinguishable from an unknown hook, so the URL
      // does not reveal which hooks exist.
      if (
        row === undefined ||
        row.webhook_token === null ||
        !(yield* constantTimeEquals(request.token, row.webhook_token).pipe(
          Effect.provideService(Digest.Digest, digest),
        ))
      ) {
        return yield* notFound;
      }
      const task = yield* decodeRow(row);
      yield* Effect.annotateCurrentSpan({ "scheduled_task.id": task.id });
      const schedule = task.schedule;
      if (schedule.type !== "webhook") return yield* notFound;

      const now = yield* localNow;
      // Anyone can reach the tunnel directly and set the relay's header, so
      // a receive time is never later than now: a future one would pin the
      // delivery in the log and slip past the task's max age.
      const receivedAt =
        request.receivedAt === undefined
          ? now
          : DateTime.min(
              Option.getOrElse(DateTime.make(request.receivedAt), () => now),
              now,
            );
      const observe = (outcome: WebhookDeliveryOutcome) =>
        observeDelivery(request, outcome, receivedAt, now);
      const deliveryId = ScheduledTaskWebhookDeliveryId.make(
        request.relayDeliveryId === undefined
          ? `delivery:${yield* random
              .uuidV4()
              .pipe(
                Effect.mapError((cause) => taskError("Could not generate delivery id.", { cause })),
              )}`
          : `delivery:relay:${request.relayDeliveryId}`,
      );
      // Claimed in its own table, kept longer than the relay holds a request,
      // because the delivery log is trimmed. A rate-limited delivery stays
      // held on the relay, so it must give up its claim or the next pass
      // would treat it as already delivered.
      let claimAcquired = false;
      const releaseClaim = <A>(result: A) =>
        !claimAcquired || request.relayDeliveryId === undefined
          ? Effect.succeed(result)
          : sql`
                DELETE FROM scheduled_task_webhook_relay_deliveries
                WHERE relay_delivery_id = ${request.relayDeliveryId}
              `.pipe(Effect.ignore, Effect.as(result));
      // From the claim until the run is forked nothing may interrupt: a
      // request dropped in between (the relay hangs up after its timeout)
      // would leave a claimed delivery that never runs, or a queue slot that
      // is never released.
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (request.relayDeliveryId !== undefined) {
            const claimed = yield* sql<{ relay_delivery_id: string }>`
                INSERT INTO scheduled_task_webhook_relay_deliveries
                  (relay_delivery_id, task_id, seen_at)
                VALUES (${request.relayDeliveryId}, ${task.id}, ${iso(now)})
                ON CONFLICT (relay_delivery_id) DO NOTHING
                RETURNING relay_delivery_id
              `.pipe(
              Effect.mapError((cause) =>
                taskError("Could not record webhook delivery.", { taskId: task.id, cause }),
              ),
            );
            if (claimed.length === 0) {
              yield* observe("duplicate");
              return { _tag: "accepted" as const, deliveryId, outcome: "duplicate" as const };
            }
            claimAcquired = true;
            yield* sql`
                DELETE FROM scheduled_task_webhook_relay_deliveries
                WHERE seen_at < ${iso(DateTime.subtract(now, { hours: 48 }))}
              `.pipe(Effect.ignore);
          }
          const log = (
            outcome: ScheduledTaskWebhookDeliveryOutcome,
            details: {
              readonly signatureVerified?: boolean;
              readonly missing?: ReadonlyArray<string>;
              readonly renderedPrompt?: string;
              readonly error?: string;
            } = {},
          ) =>
            recordDelivery({
              id: deliveryId,
              taskId: task.id,
              receivedAt: iso(receivedAt),
              request,
              outcome,
              signatureVerified: details.signatureVerified ?? false,
              missing: details.missing ?? [],
              renderedPrompt: details.renderedPrompt ?? null,
              ...(details.error === undefined ? {} : { error: details.error }),
            });

          // Reject floods before signature work or rejection-log writes; valid
          // deliveries give this reservation back once validation succeeds.
          const rejectionReservation = { at: DateTime.toEpochMillis(now) };
          const rejectionSlot = yield* takeRateSlot(
            task.id,
            DateTime.toEpochMillis(now),
            webhookRejectedRateWindows,
            rejectionReservation,
          );
          if (rejectionSlot !== "allowed") {
            if (rejectionSlot === "first_rejected") yield* log("rate_limited");
            yield* observe("rate_limited");
            return yield* releaseClaim({ _tag: "rate_limited", outcome: "rate_limited" } as const);
          }
          if (!task.enabled) {
            yield* log("disabled");
            yield* observe("disabled");
            return { _tag: "disabled" as const };
          }
          const signature = schedule.signature;
          if (signature !== null) {
            const verified =
              row.webhook_secret !== null &&
              (yield* verifyWebhookSignature({
                signature,
                secret: row.webhook_secret,
                headers: request.headers,
                body: request.body,
              }).pipe(Effect.provideService(Mac.Mac, mac)));
            if (!verified) {
              yield* log("rejected_signature");
              yield* observe("rejected_signature");
              return { _tag: "rejected_signature" as const };
            }
          }
          const maxAgeMinutes = schedule.maxDeliveryAgeMinutes ?? null;
          if (
            maxAgeMinutes !== null &&
            DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt) >
              maxAgeMinutes * 60_000
          ) {
            yield* log("expired", { signatureVerified: signature !== null });
            yield* observe("expired");
            return { _tag: "expired" as const };
          }

          const refundRejectionSlot = Ref.update(webhookRejectedRateWindows, (windows) => {
            const current = windows.get(task.id);
            if (current === undefined) return windows;
            return new Map(windows).set(task.id, {
              ...current,
              accepted: current.accepted.filter((entry) => entry !== rejectionReservation),
            });
          });

          const failedFilter = findFailedWebhookFilter(schedule.filters ?? [], request);
          if (failedFilter !== null) {
            if (yield* takeFilteredLogSlot(task.id, DateTime.toEpochMillis(now))) {
              yield* log("filtered", {
                signatureVerified: signature !== null,
                error: describeFailedWebhookFilter(failedFilter),
              });
            }
            yield* refundRejectionSlot;
            yield* observe("filtered");
            return yield* releaseClaim({
              _tag: "accepted" as const,
              deliveryId,
              outcome: "filtered" as const,
            });
          }

          const runWindow = (yield* Ref.get(webhookRateWindows)).get(task.id);
          if (
            schedule.dedupe === undefined &&
            (runWindow?.accepted.filter((entry) => DateTime.toEpochMillis(now) - entry.at < 60_000)
              .length ?? 0) >= WEBHOOK_RATE_LIMIT_PER_MINUTE
          ) {
            if ((yield* takeRateSlot(task.id, DateTime.toEpochMillis(now))) === "first_rejected")
              yield* log("rate_limited");
            yield* observe("rate_limited");
            return yield* releaseClaim({ _tag: "rate_limited", outcome: "rate_limited" } as const);
          }
          const reserve = takeRateSlot(task.id, DateTime.toEpochMillis(now)).pipe(
            Effect.flatMap((slot) => (slot === "allowed" ? Effect.void : Effect.fail(slot))),
          );
          const queueKey = `${task.id}\u0000${task.createdAt}`;
          const checkCapacity = Effect.gen(function* () {
            const [row] = yield* sql<{
              count: number;
            }>`SELECT COUNT(*) AS count FROM scheduled_task_webhook_pending
              WHERE task_id = ${task.id} AND state IN ('pending', 'dispatching', 'running')`;
            if (
              (row?.count ?? 0) + ((yield* Ref.get(webhookQueued)).get(queueKey) ?? 0) >=
              WEBHOOK_MAX_QUEUED_PER_TASK
            )
              return yield* Effect.fail("queue_full" as const);
          }).pipe(
            Effect.mapError((cause) => (cause === "queue_full" ? cause : dedupeError(cause))),
          );
          const admit = <A, E>(effect: Effect.Effect<A, E>) =>
            sql.withTransaction(effect).pipe(
              Effect.catch((cause) =>
                cause === "first_rejected" || cause === "rejected" || cause === "queue_full"
                  ? Effect.succeed({
                      outcome:
                        cause === "queue_full"
                          ? ("queue_full" as const)
                          : ("rate_limited" as const),
                      log: cause === "first_rejected",
                    })
                  : Effect.fail(isScheduledTaskError(cause) ? cause : dedupeError(cause)),
              ),
            );
          const deduped =
            schedule.dedupe === undefined
              ? "run"
              : yield* admit(
                  Effect.gen(function* () {
                    const outcome = yield* acceptWebhookDedupe(
                      task,
                      request,
                      deliveryId,
                      DateTime.toEpochMillis(now),
                      reserve,
                      takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now)),
                      checkCapacity,
                      (ownerId) => replaceDeliveryRequest(ownerId, request),
                    ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
                    if (
                      outcome === "pending" ||
                      outcome === "coalesced" ||
                      (outcome === "duplicate" &&
                        (yield* takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now))))
                    )
                      yield* log(outcome === "pending" ? "accepted" : outcome, {
                        signatureVerified: signature !== null,
                      });
                    return outcome;
                  }),
                );
          if (typeof deduped !== "string") {
            yield* refundRejectionSlot;
            if (deduped.log) yield* log("rate_limited");
            yield* observe(deduped.outcome);
            return yield* releaseClaim({ _tag: "rate_limited", outcome: deduped.outcome } as const);
          }
          if (deduped !== "run") {
            if (deduped !== "coalesced" && deduped !== "coalesced_unlogged")
              yield* refundRejectionSlot;
            const outcome =
              deduped === "pending"
                ? "accepted"
                : deduped === "coalesced_unlogged"
                  ? "coalesced"
                  : deduped;
            yield* observe(outcome);
            if (deduped === "duplicate")
              return yield* releaseClaim({ _tag: "accepted", deliveryId, outcome } as const);
            claimAcquired = false;
            return { _tag: "accepted", deliveryId, outcome } as const;
          }
          const frameId = yield* random.randomBytes(6).pipe(
            Effect.map((bytes) => Buffer.from(bytes).toString("hex")),
            Effect.mapError((cause) => taskError("Could not generate frame id.", { cause })),
          );
          const rendered = renderWebhookPrompt(task.prompt, request, frameId);
          // Providers trim the prompt before checking, so whitespace around
          // it is free.
          if (rendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
            yield* log("dispatch_failed", {
              signatureVerified: signature !== null,
              missing: rendered.missing,
              renderedPrompt: rendered.prompt,
              error: PROMPT_TOO_LONG,
            });
            yield* releaseReplay(deliveryId);
            yield* observe("prompt_too_long");
            return yield* releaseClaim({
              _tag: "accepted" as const,
              deliveryId,
              outcome: "prompt_too_long" as const,
            });
          }
          // Bound the deliveries one task holds, so steady traffic to a stuck
          // task cannot pile up parked fibers.
          yield* refundRejectionSlot;
          let queueReserved = false;
          const release = Effect.suspend(() => {
            if (!queueReserved) return Effect.void;
            queueReserved = false;
            return Ref.update(webhookQueued, (counts) => {
              const next = new Map(counts);
              const count = (next.get(queueKey) ?? 1) - 1;
              if (count <= 0) next.delete(queueKey);
              else next.set(queueKey, count);
              return next;
            });
          });
          // Serialize immediate reservations with persisted window admission.
          const reserveImmediate = Effect.gen(function* () {
            yield* checkCapacity;
            yield* reserve;
            yield* Ref.update(webhookQueued, (counts) =>
              new Map(counts).set(queueKey, (counts.get(queueKey) ?? 0) + 1),
            );
            queueReserved = true;
          });
          const admitted = yield* admit(
            Effect.gen(function* () {
              const outcome = yield* acceptImmediateWebhookDedupe(
                task,
                request,
                deliveryId,
                DateTime.toEpochMillis(now),
                reserveImmediate,
              ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
              if (outcome === "duplicate") {
                if (yield* takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now)))
                  yield* log("duplicate", { signatureVerified: signature !== null });
              } else
                yield* log("accepted", {
                  signatureVerified: signature !== null,
                  missing: rendered.missing,
                  renderedPrompt: rendered.prompt,
                });
              return outcome;
            }),
          ).pipe(Effect.onError(() => release));
          if (typeof admitted !== "string") {
            yield* release;
            if (admitted.log) yield* log("rate_limited");
            yield* observe(admitted.outcome);
            return yield* releaseClaim({
              _tag: "rate_limited",
              outcome: admitted.outcome,
            } as const);
          }
          if (admitted === "duplicate") {
            yield* release;
            yield* observe("duplicate");
            return yield* releaseClaim({
              _tag: "accepted",
              deliveryId,
              outcome: "duplicate",
            } as const);
          }
          yield* observe("accepted");
          const permit = yield* webhookPermit(task.id);
          yield* runWebhookDelivery(task, deliveryId, rendered.prompt).pipe(
            permit.withPermits(1),
            Effect.ensuring(release),
            // A relay-delivered webhook is traced to the relay; the run it starts is local work
            // whose spans carry workspace paths.
            withLocalTracing,
            Effect.forkIn(serviceScope),
          );
          // Dispatch owns the accepted delivery now; retries must keep its claim.
          claimAcquired = false;
          return { _tag: "accepted" as const, deliveryId, outcome: "accepted" as const };
        }).pipe(
          Effect.onError(() =>
            Effect.all([
              releaseClaim(undefined),
              (request.relayDeliveryId === undefined || claimAcquired
                ? releaseReplay(deliveryId)
                : Effect.void
              ).pipe(Effect.ignore),
            ]),
          ),
        ),
      );
    });

    const dispatchPending = Effect.fn("ScheduledTaskService.dispatchPendingWebhooks", {
      attributes: routineSpan,
    })(function* () {
      const now = DateTime.toEpochMillis(yield* localNow);
      if (yield* pendingWebhooks.isIdle(now)) return;
      const readVersion = yield* pendingWebhooks.version;
      yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'dispatching' WHERE state = 'pending' AND due_at <= ${now}`;
      const tasks = yield* sql<{ task_id: ScheduledTaskId }>`
        SELECT DISTINCT task_id FROM scheduled_task_webhook_pending WHERE state IN ('dispatching', 'running', 'completed', 'failed')
      `.pipe(NodeSqliteClient.readOnly);
      // Workers can leave rows behind to retry, so keep polling while any are claimed.
      if (tasks.length === 0) {
        const [next] = yield* sql<{ due_at: number | null }>`
          SELECT MIN(due_at) AS due_at FROM scheduled_task_webhook_pending WHERE state = 'pending'
        `.pipe(NodeSqliteClient.readOnly);
        yield* pendingWebhooks.record(readVersion, next?.due_at ?? Infinity, now);
      }
      yield* Effect.forEach(
        tasks,
        ({ task_id: taskId }) => {
          // One worker per task waits on its permit, then drains persisted rows in order.
          // Other tasks remain independent and ticks never reload an active task's payloads.
          const dispatch = Effect.gen(function* () {
            while (true) {
              const [entry] = yield* sql<{
                delivery_id: string;
                task_json: string;
                request_json: string;
                state: string;
                dispatch_prompt: string | null;
                gate_outcome_json: string | null;
              }>`
              SELECT delivery_id, task_json, request_json, state, dispatch_prompt, gate_outcome_json
              FROM scheduled_task_webhook_pending
              WHERE task_id = ${taskId} AND state IN ('dispatching', 'running', 'completed', 'failed') ORDER BY due_at, rowid LIMIT 1
            `.pipe(NodeSqliteClient.readOnly);
              if (entry === undefined) return;
              const remove = sql`DELETE FROM scheduled_task_webhook_pending WHERE delivery_id = ${entry.delivery_id}`;
              if (entry.state === "completed" || entry.state === "failed") {
                if (entry.state === "failed") {
                  yield* markDeliveryFailed(entry.delivery_id, "The run failed to start.");
                  yield* releaseFailedDelivery(entry.delivery_id);
                }
                yield* remove;
                continue;
              }
              const prepared = yield* Effect.gen(function* () {
                // A running row was already sent (or passed its gate), so recovery keeps the prompt and gate outcome it persisted.
                const current = entry.state === "dispatching" ? yield* findTask(taskId) : null;
                const snapshot = yield* decodePendingTask(entry.task_json);
                // The snapshot keeps the identity runTask checks; the prompt is the one saved now.
                const task =
                  current?.createdAt === snapshot.createdAt && current.prompt !== snapshot.prompt
                    ? { ...snapshot, prompt: current.prompt }
                    : snapshot;
                const request = yield* decodePendingRequest(entry.request_json);
                const frameId = Buffer.from(yield* random.randomBytes(6)).toString("hex");
                const rendered = renderWebhookPrompt(task.prompt, request, frameId);
                const recoveredGateOutcome =
                  entry.state === "running" && entry.gate_outcome_json !== null
                    ? yield* decodeRecordedGateOutcome(entry.gate_outcome_json)
                    : null;
                const dispatchPrompt =
                  entry.state === "running" && entry.dispatch_prompt !== null
                    ? entry.dispatch_prompt
                    : rendered.prompt;
                return {
                  task,
                  taskJson: task === snapshot ? null : yield* encodePendingTask(task),
                  rendered,
                  dispatchPrompt,
                  recoveredGateOutcome,
                };
              }).pipe(Effect.exit);
              if (Exit.isFailure(prepared)) {
                if (Cause.hasInterruptsOnly(prepared.cause))
                  return yield* Effect.failCause(prepared.cause);
                yield* markDeliveryFailed(
                  entry.delivery_id,
                  "The pending webhook payload could not be prepared.",
                );
                yield* releaseFailedDelivery(entry.delivery_id);
                yield* remove;
                continue;
              }
              const { task, taskJson, rendered, dispatchPrompt, recoveredGateOutcome } =
                prepared.value;
              if (dispatchPrompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
                yield* markDeliveryFailed(entry.delivery_id, PROMPT_TOO_LONG);
                yield* releaseFailedDelivery(entry.delivery_id);
              } else {
                if (taskJson !== null)
                  yield* sql`UPDATE scheduled_task_webhook_pending SET task_json = ${taskJson} WHERE delivery_id = ${entry.delivery_id}`;
                yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'accepted', error = NULL, rendered_prompt = ${loggedWebhookPrompt(dispatchPrompt)}, missing_fields_json = ${encodeMissingFieldsJson(rendered.missing)} WHERE delivery_id = ${entry.delivery_id}`;
                if (
                  !(yield* runWebhookDelivery(task, entry.delivery_id, dispatchPrompt, {
                    skipGate: entry.state === "running",
                    ...(recoveredGateOutcome === null ? {} : { recoveredGateOutcome }),
                  }))
                )
                  return;
              }
              yield* remove;
            }
          });
          // The worker owns its reservation, so an interrupt anywhere still releases it.
          return Effect.acquireUseRelease(
            Ref.modify(pendingInFlight, (active) =>
              active.has(taskId)
                ? ([false, active] as const)
                : ([true, new Set(active).add(taskId)] as const),
            ),
            (reserved) =>
              reserved
                ? webhookPermit(taskId).pipe(
                    Effect.flatMap((permit) => dispatch.pipe(permit.withPermits(1))),
                    Effect.catch((cause) =>
                      Effect.logWarning("Pending webhook dispatch failed", { cause }),
                    ),
                    Effect.withSpan("ScheduledTaskService.dispatchPendingWebhook", {
                      root: true,
                    }),
                  )
                : Effect.void,
            (reserved) =>
              reserved
                ? Ref.update(pendingInFlight, (active) => {
                    const next = new Set(active);
                    next.delete(taskId);
                    return next;
                  })
                : Effect.void,
          ).pipe(Effect.forkIn(serviceScope));
        },
        { discard: true },
      );
    });
    yield* scheduler.register("webhook-coalescing", dispatchPending());

    return ScheduledTaskService.of({
      list,
      find: findTask,
      findSettled,
      subscribeList,
      upsert,
      setEnabled,
      delete: deleteTask,
      deleteForThread,
      moveThreadTasks,
      runNow,
      rotateWebhookToken,
      listWebhookDeliveries,
      getWebhookDelivery,
      triggerWebhook,
    });
  }),
);
