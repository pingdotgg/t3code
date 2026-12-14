import { recordScheduledReceipt } from "../failures/contracts.ts";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import { repositoryGroupingKeyOf, repositoryMatchRank } from "@t3tools/contracts/environment";
import {
  type MemoryHolder,
  MemoryShortage,
  type MemoryStarvation,
} from "@t3tools/contracts/hostMemory";
import {
  managedPolicyDeniedMessage,
  managedRuntimeModeDenial,
} from "@t3tools/contracts/managedPolicy";
import {
  AutoRoutingConstraints,
  hasVendorExclusions,
  ModelSelection,
} from "@t3tools/contracts/modelSelection";
import {
  isOrchestrationV2TerminalRunStatus,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type {
  OrchestratorMcpSharedScheduledTasksResult,
  OrchestratorMcpSharedTaskActivityResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  compareScheduledTaskSharedRevisions,
  DEFAULT_RUN_CONDITION_TIMEOUT_SECONDS,
  DEFAULT_SCHEDULED_TASK_MAX_LIVE_RUNS,
  defaultCatchUpMissedRun,
  defaultScheduledTaskMachineOrder,
  MAX_SCHEDULED_TASK_DESCRIPTION_LENGTH,
  MAX_SCHEDULED_TASK_MAX_LIVE_RUNS,
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  RUN_CONDITION_FAILING_STREAK,
  ScheduledTask,
  type ScheduledTaskApplySharedInput,
  type ScheduledTaskApplySharedResult,
  ScheduledTaskCapExemption,
  scheduledTaskCapExemptionForPeer,
  ScheduledTaskChangedBy,
  ScheduledTaskDelegateProviders,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskDeleteResult,
  ScheduledTaskDescription,
  ScheduledTaskError,
  ScheduledTaskFailingCheck,
  ScheduledTaskRunSummary,
  SCHEDULED_TASK_OUTCOME_LIMIT,
  type ScheduledTaskGetWebhookDeliveryInput,
  type ScheduledTaskGetWebhookDeliveryResult,
  type ScheduledTaskListResult,
  type ScheduledTaskListRunsInput,
  type ScheduledTaskListRunsResult,
  type ScheduledTaskListWebhookDeliveriesInput,
  type ScheduledTaskListWebhookDeliveriesResult,
  type ScheduledTaskMutationResult,
  ScheduledTaskNoWorkSkip,
  ScheduledTaskOneMachineDecision,
  ScheduledTaskProjectMachineOrder,
  type ScheduledTaskRecentRunCounts,
  type ScheduledTaskReorderPinnedInput,
  type ScheduledTaskReorderPinnedResult,
  type ScheduledTaskRotateWebhookTokenInput,
  ScheduledTaskRunCheck,
  ScheduledTaskRunCondition,
  ScheduledTaskRunFailover,
  type ScheduledTaskRunNowInput,
  type ScheduledTaskRunNowResult,
  ScheduledTaskRunRecord,
  type ScheduledTaskRunSkipReason,
  type ScheduledTaskRunTrigger,
  ScheduledTaskRunUnresolvedFallback,
  ScheduledTaskRunUsageLimit,
  type ScheduledTaskSetEnabledInput,
  type ScheduledTaskSetFollowsDefaultModelInput,
  type ScheduledTaskSetFollowsDefaultModelResult,
  type ScheduledTaskSetGroupInput,
  type ScheduledTaskSetGroupPausedInput,
  type ScheduledTaskSetGroupPausedResult,
  type ScheduledTaskSetPlacementInput,
  type ScheduledTaskSetPlacementResult,
  scheduledTaskMachineOrderWitness,
  scheduledTaskSharedProjectKey,
  type ScheduledTaskSharedRevision,
  ScheduledTaskSharing,
  type ScheduledTaskThreadMode,
  scheduledTaskThreadMode,
  type ScheduledTaskUpsertInput,
  ScheduledTaskWebhookDeliveryId,
  type ScheduledTaskWebhookDeliveryOutcome,
  type ScheduledTaskWebhookFilter,
  type ScheduledTaskWebhookSignature,
  STANDARD_WEBHOOKS_REPLAY_KEY,
} from "@t3tools/contracts/scheduledTask";
import {
  isProviderInstanceBackgroundAllowed,
  resolveProjectProviderInstanceEnabled,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import type { ScheduledTaskPlacement } from "@t3tools/contracts/settingsPrimitives";
import { sameThreadFolder } from "@t3tools/contracts/threadFolders";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { pinnedModelSelection } from "@t3tools/shared/model";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Duration from "effect/Duration";
import * as Metric from "effect/Metric";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import * as AccountRouting from "../orchestration-v2/AccountRouting.ts";
import {
  AutoQuotaRouting,
  describeAutoRouteExclusions,
} from "../orchestration-v2/AutoQuotaRouting.ts";
import * as NetworkRecoveryWorker from "../orchestration-v2/NetworkRecoveryWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as RunConditionCheck from "./RunConditionCheck.ts";
import { originalDemandId } from "../orchestration-v2/demandId.ts";
import * as SharedTaskPeerCheck from "./SharedTaskPeerCheck.ts";
import * as RepoConcurrencyAdmission from "../peer/RepoConcurrencyAdmission.ts";
import * as PromptFileReader from "./PromptFileReader.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  OrchestratorAutoRouteUnavailableError,
  OrchestratorDispatchError,
} from "../orchestration-v2/Orchestrator.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { resolveScheduledTaskDefaultModelSelection } from "@t3tools/shared/projectSettings";
import * as DueHint from "../scheduling/DueHint.ts";
import { isDraining as isUpdateDraining, tryAdmitStart } from "../cloud/updateDrain.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LaunchJournal from "./LaunchJournal.ts";
import { scheduledTaskWorkKey } from "./scheduledTaskWorkKey.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import {
  isMissedFixedTimeRun,
  isSameSchedule,
  latestAlignedIntervalRunAt,
  latestMissedFixedTimeRun,
  nextAlignedIntervalRunAt,
  nextScheduledRunAt,
  occurrenceSlot,
} from "./Schedule.ts";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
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
import {
  constantTimeEquals,
  standardWebhooksKey,
  verifyWebhookSignature,
} from "./webhookVerification.ts";
import { withLocalTracing } from "@t3tools/shared/relayTracing";
import { routineSpan } from "@t3tools/shared/observability";

export const WEBHOOK_ROUTE_PREFIX = "/api/hooks";

/** The task a create carrying this idempotency key writes, and rewrites when the key is replayed. */
export const scheduledTaskIdForCommand = (commandId: CommandId) =>
  ScheduledTaskId.make(`scheduled-task:${commandId}`);
const isScheduledTaskError = Schema.is(ScheduledTaskError);
const isLostPromptFileRead = (
  error: PromptFileReader.PromptFileReadError | ScheduledTaskError,
): error is PromptFileReader.PromptFileReadError =>
  error._tag === "PromptFileReadError" && error.lostConnection;
const isOrchestratorDispatchError = Schema.is(OrchestratorDispatchError);
const isAutoRouteUnavailable = Schema.is(OrchestratorAutoRouteUnavailableError);
const isThreadLaunchError = Schema.is(ThreadLaunchService.ThreadLaunchError);
const PROMPT_TOO_LONG = "The filled-in prompt is too long.";
const witnessNotInOrder = (taskId: ScheduledTaskId) =>
  new ScheduledTaskError({
    message: "The witness must be a machine in the project's machine order.",
    taskId,
    reason: "witness_not_in_order",
  });
const witnessUnconfirmed = (taskId: ScheduledTaskId, machines: ReadonlyArray<string>) =>
  new ScheduledTaskError({
    message: `Every machine in the order must run a version that supports the witness: ${machines.join(", ")} could not be confirmed.`,
    taskId,
    reason: "witness_unconfirmed",
  });
const revisionRequired = (taskId: ScheduledTaskId) =>
  new ScheduledTaskError({
    message:
      "Editing a stored task needs the revision it was read at, so a change made since can't be overwritten.",
    taskId,
    reason: "revision_required",
  });
const revisionConflict = (taskId: ScheduledTaskId) =>
  new ScheduledTaskError({
    message: "This task was changed since it was loaded. Reload it to see the latest version.",
    taskId,
    reason: "revision_conflict",
  });
// Recorded in scheduled_task_upgrades once shares stored before origin keys have moved there.
const ORIGIN_KEYED_SHARES_UPGRADE = "origin-keyed-shares";
// The changer older releases recorded on the tasks a fleet pause turned off; the upgrade finds
// them by it and restores them under it.
const FLEET_PAUSE_CHANGER: ScheduledTaskChanger = {
  kind: "mcp",
  threadId: null,
  client: "fleet pause",
};
const FLEET_PAUSE_RUN_NOW_REFUSAL =
  "A fleet pause holds this machine's scheduled tasks. Resume the pause to run one.";
const INTERRUPTED_BY_RESTART = "Run was interrupted by a server restart.";
const MINUTE_MS = 60_000;
const MAX_INTERVAL_BACKOFF_MS = 2 * 60 * MINUTE_MS;
// An occurrence of a one-machine task counts as run if a machine started it within this
// long before the occurrence was due.
const ONE_MACHINE_WINDOW_CAP_MS = 12 * 60 * MINUTE_MS;
const ONE_MACHINE_GRACE_CAP_MS = 5 * MINUTE_MS;
// Occurrence claims outlive every watch of their occurrence: a slow machine may still ask about one.
const ONE_MACHINE_CLAIM_RETENTION_MS = 30 * 24 * 60 * MINUTE_MS;
const WEBHOOK_DELIVERY_RETENTION = 50;
// A machine that has not pulled shared tasks for this long no longer counts as one they reach.
const SHARED_PULLER_RETENTION_MS = 30 * 24 * 60 * MINUTE_MS;
const sharedPullerCutoff = (now: DateTime.Utc) =>
  DateTime.formatIso(DateTime.subtract(now, { milliseconds: SHARED_PULLER_RETENTION_MS }));
interface RunConditionRow {
  readonly command: string;
  readonly timeout_seconds: number;
}
/** The task's check that ran first; its answer goes into the record of a gate that then skips. */
interface CheckedOccurrence {
  readonly condition: RunConditionRow;
  readonly check: ScheduledTaskRunCheck;
  readonly startedAt: DateTime.DateTime;
}

const RUN_HISTORY_RETENTION = 50;
// Each kept apart, so a frequent check that finds no work, or a long usage limit, cannot push
// real runs out of history.
const QUIET_SKIP_REASONS = [
  "no_work",
  "usage_limited",
  "auto_route_unavailable",
  "live_run_limit",
  "memory",
  "repo_capacity",
] as const satisfies ReadonlyArray<ScheduledTaskRunSkipReason>;
const QUIET_SKIP_RETENTION = 10;
// The newest run chats a live-run count reads: room for a full limit plus as many Run now runs.
// An older chat that works again does not hold runs back.
const LIVE_RUN_CHECK_LIMIT = 2 * MAX_SCHEDULED_TASK_MAX_LIVE_RUNS;
type StalledWork = NonNullable<
  Effect.Success<ReturnType<typeof ThreadManagementService.stalledWork>>
>;
// Runs (not skips) this recent stay beyond the newest 50, so usage can count a group's runs over
// 90 days. Daily counts are kept as long.
const RUN_HISTORY_WINDOW_MS = 90 * 24 * 60 * MINUTE_MS;
const runHistoryCutoff = (startedAt: string) =>
  DateTime.formatIso(DateTime.makeUnsafe(Date.parse(startedAt) - RUN_HISTORY_WINDOW_MS));
/** The UTC day `scheduled_task_daily_counts` files an ISO time under. */
const utcDay = (isoTime: string) => isoTime.slice(0, 10);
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

type UpsertWebhookSignature = Extract<
  ScheduledTaskUpsertInput["schedule"],
  { readonly type: "webhook" }
>["signature"];
type WebhookDedupe = Extract<ScheduledTask["schedule"], { readonly type: "webhook" }>["dedupe"];

const storedWebhookSignature = (
  signature: UpsertWebhookSignature,
): ScheduledTaskWebhookSignature | null => {
  if (signature == null) return null;
  if ("scheme" in signature) return { scheme: signature.scheme };
  return {
    header: signature.header.toLowerCase(),
    encoding: signature.encoding,
    prefix: signature.prefix,
  };
};

/** Standard Webhooks senders retry with the same `webhook-id`, so it is the replay key unless one is set. */
const webhookDedupe = (signature: UpsertWebhookSignature, dedupe: WebhookDedupe) => {
  if (signature == null || !("scheme" in signature) || dedupe?.replayKey !== undefined)
    return dedupe === undefined ? {} : { dedupe };
  return { dedupe: { ...dedupe, replayKey: STANDARD_WEBHOOKS_REPLAY_KEY } };
};

const decodeTask = Schema.decodeUnknownEffect(ScheduledTask);
const decodeRunRecord = Schema.decodeUnknownOption(ScheduledTaskRunRecord);
const decodeTaskId = Schema.decodeUnknownOption(ScheduledTaskId);
const decodeDescription = Schema.decodeUnknownEffect(
  Schema.optional(Schema.NullOr(ScheduledTaskDescription)),
);
const DescriptionJson = Schema.fromJsonString(Schema.NullOr(ScheduledTaskDescription));
const decodeDescriptionJson = Schema.decodeUnknownEffect(DescriptionJson);
const encodeDescriptionJson = Schema.encodeSync(DescriptionJson);
const decodeScheduleJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.schedule),
);
const decodeWorkspaceStrategyJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.workspaceStrategy),
);
const decodeModelSelectionJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.modelSelection),
);
const FallbackModelSelectionsJson = Schema.fromJsonString(Schema.Array(ModelSelection));
const encodeFallbackModelSelectionsJson = Schema.encodeSync(FallbackModelSelectionsJson);
const decodeFallbackModelSelectionsJson = Schema.decodeUnknownEffect(FallbackModelSelectionsJson);
const decodeSharedProjectJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTaskSharing.fields.project),
);
const decodeExcludedEnvironmentsJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTaskSharing.fields.excludedEnvironmentIds),
);
const decodeUncheckedJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTaskOneMachineDecision.fields.unchecked),
);
const decodeMachineOrderRow = Schema.decodeUnknownEffect(
  Schema.Struct({
    project: Schema.fromJsonString(ScheduledTaskProjectMachineOrder.fields.project),
    order: Schema.fromJsonString(ScheduledTaskProjectMachineOrder.fields.order),
    witnessEnvironmentId: ScheduledTaskProjectMachineOrder.fields.witnessEnvironmentId,
    revision: ScheduledTaskProjectMachineOrder.fields.revision,
  }),
);
const decodeRunConditionJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTaskRunCondition),
);
const decodeNoWorkSkipJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTaskNoWorkSkip),
);
const decodeRunSummary = Schema.decodeUnknownEffect(Schema.fromJsonString(ScheduledTaskRunSummary));
const decodeFailingCheckJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTaskFailingCheck),
);
const ChangedByJson = Schema.fromJsonString(ScheduledTaskChangedBy);
const decodeChangedByJson = Schema.decodeUnknownEffect(ChangedByJson);
const encodeChangedByJson = Schema.encodeSync(ChangedByJson);
const decodeRunCheckJson = Schema.decodeUnknownOption(Schema.fromJsonString(ScheduledTaskRunCheck));
const RunUsageLimitJson = Schema.fromJsonString(ScheduledTaskRunUsageLimit);
const decodeRunUsageLimitJson = Schema.decodeUnknownOption(RunUsageLimitJson);
const McpServersJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeMcpServersJson = Schema.decodeUnknownOption(McpServersJson);
const encodeMcpServersJson = Schema.encodeSync(McpServersJson);
const encodeRunUsageLimitJson = Schema.encodeSync(RunUsageLimitJson);
const RunMemoryJson = Schema.fromJsonString(MemoryShortage);
const decodeRunMemoryJson = Schema.decodeUnknownOption(RunMemoryJson);
const encodeRunMemoryJson = Schema.encodeSync(RunMemoryJson);
const RunUnresolvedFallbacksJson = Schema.fromJsonString(
  Schema.Array(ScheduledTaskRunUnresolvedFallback),
);
const decodeRunUnresolvedFallbacksJson = Schema.decodeUnknownOption(RunUnresolvedFallbacksJson);
const encodeRunUnresolvedFallbacksJson = Schema.encodeSync(RunUnresolvedFallbacksJson);
// A one-time task keeps its only occurrence and tries again this much later.
const ONCE_MEMORY_RETRY = Duration.minutes(5);
// Long enough that a brief spike, which the next occurrence outlasts, raises no notice.
const MEMORY_STARVATION_AFTER_MS = 60 * MINUTE_MS;
const MEMORY_STARVATION_REREAD_NANOS = BigInt(5 * MINUTE_MS) * 1_000_000n;
// One moment of refusals (a sparse task, or tasks due on the same tick) is not a streak, however
// long ago it was.
const MEMORY_STARVATION_MIN_REFUSALS = 2;
// An automated scheduled occurrence deferred by the per-repo cap retries once a slot can open.
const REPO_CAPACITY_RETRY = Duration.minutes(2);
const decodeCapExemption = Schema.decodeUnknownOption(ScheduledTaskCapExemption);
const RoutingConstraintsJson = Schema.fromJsonString(AutoRoutingConstraints);
const decodeRoutingConstraintsJson = Schema.decodeUnknownOption(RoutingConstraintsJson);
const encodeRoutingConstraintsJson = Schema.encodeSync(RoutingConstraintsJson);
const hasRoutingConstraints = (constraints: AutoRoutingConstraints): boolean =>
  constraints.capabilityTier !== undefined ||
  constraints.minTier !== undefined ||
  hasVendorExclusions(constraints);
const DelegateProvidersJson = Schema.fromJsonString(ScheduledTaskDelegateProviders);
const decodeDelegateProvidersJson = Schema.decodeUnknownEffect(DelegateProvidersJson);
const encodeDelegateProvidersSchema = Schema.encodeSync(DelegateProvidersJson);
const encodeDelegateProvidersJson = (drivers: ReadonlyArray<ProviderDriverKind>) =>
  encodeDelegateProvidersSchema([...new Set(drivers)]);
const HeadersJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const MissingFieldsJson = Schema.fromJsonString(Schema.Array(Schema.String));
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

const FixedTimeOrigin = Schema.Struct({
  at: Schema.String,
  timeZone: Schema.String,
  schedule: ScheduledTask.fields.schedule,
});
type FixedTimeOrigin = typeof FixedTimeOrigin.Type;
const UsageHoldJson = Schema.fromJsonString(
  Schema.Struct({
    until: Schema.String,
    heldOccurrence: Schema.NullOr(FixedTimeOrigin),
    dispatchAt: Schema.optional(Schema.String),
  }),
);
const encodeUsageHold = Schema.encodeSync(UsageHoldJson);
const decodeUsageHold = Schema.decodeUnknownOption(UsageHoldJson);

interface DueTask extends ScheduledTask {
  readonly incarnation: string;
  readonly usageHold: string | null;
}

function currentUsageHold(task: DueTask) {
  if (task.usageHold === null) return null;
  const hold = Option.getOrNull(decodeUsageHold(task.usageHold));
  return hold?.until === task.nextRunAt ? hold : null;
}

function fixedTimeOrigin(task: DueTask): FixedTimeOrigin | null {
  const due = task.nextRunAt;
  if (due === null || task.schedule.type !== "fixed_time") return null;
  const origin =
    task.usageHold === null
      ? { at: due, timeZone: DateTime.zoneMakeLocal().id, schedule: task.schedule }
      : currentUsageHold(task)?.heldOccurrence;
  if (!origin || !isSameSchedule(task.schedule, origin.schedule)) return null;
  const at = Date.parse(origin.at);
  if (!(Date.parse(task.createdAt) <= at && at <= Date.parse(due))) return null;
  const zone = Option.getOrNull(DateTime.zoneMakeNamed(origin.timeZone));
  if (zone === null) return null;
  const slot = latestMissedFixedTimeRun(
    task.schedule,
    DateTime.setZone(DateTime.makeUnsafe(at), zone),
  );
  return slot !== null && iso(slot.at) === origin.at ? origin : null;
}

interface ScheduledTaskRow {
  readonly incarnation_id?: string | null;
  /** The run the task is on; null before its first run since run ids were stored. */
  readonly last_run_id?: string | null;
  readonly usage_hold_json?: string | null;
  readonly task_id: string;
  readonly title: string;
  readonly description_json: string | null;
  readonly prompt: string;
  readonly enabled: number;
  readonly schedule_json: string;
  readonly project_id: string;
  readonly thread_id: string | null;
  readonly thread_mode: string;
  readonly workspace_strategy_json: string;
  readonly model_selection_json: string;
  readonly fallback_model_selections_json: string | null;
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
  /** Null when the last run predates the app recording it, so its occurrence is unknown. */
  readonly last_run_trigger: string | null;
  readonly last_run_scheduled_for: string | null;
  readonly run_count: number;
  readonly webhook_token: string | null;
  readonly webhook_secret: string | null;
  /** From scheduled_task_sidebar; absent where a query does not join it. */
  readonly pinned_at?: string | null;
  readonly pin_order_key?: string | null;
  readonly pin_ordered_at?: string | null;
  readonly placement?: ScheduledTaskPlacement;
  readonly last_run_thread_id?: string | null;
  readonly follows_default_model?: number;
  readonly shared_revision_at?: string | null;
  readonly shared_revision_environment_id?: string | null;
  readonly shared_project_json?: string | null;
  readonly shared_excluded_environment_ids_json?: string | null;
  readonly shared_run_on?: string | null;
  readonly decision_at?: string | null;
  readonly decision_ran_on?: string | null;
  readonly decision_unchecked_json?: string | null;
  readonly decision_unconfirmed?: number | null;
  readonly decision_other_version?: number | null;
  /** From scheduled_task_catch_up: null when the task keeps the default. */
  readonly catch_up_missed_run?: number | null;
  /** From scheduled_task_run_conditions: null when the task has none. */
  readonly run_condition_json?: string | null;
  /** The newest no-work skip from scheduled_task_runs; it outlives the condition that made it. */
  readonly no_work_skip_json?: string | null;
  readonly run_summary_json?: string;
  /** The newest check from scheduled_task_runs while the task's condition keeps failing, else null. */
  readonly failing_check_json?: string | null;
  /** From scheduled_task_prompt_files: null when the task runs its own prompt. */
  readonly prompt_file_path?: string | null;
  readonly prompt_file_read_at?: string | null;
  readonly prompt_file_ref?: string | null;
  readonly prompt_file_commit?: string | null;
  /** From scheduled_task_group: null when the task has no group. */
  readonly group_label?: string | null;
  readonly paused_with_group?: number | null;
  /** From scheduled_task_delegate_providers: null when the task needs none. */
  readonly delegate_providers_json?: string | null;
  /** From scheduled_task_live_run_limit: null for the default. */
  readonly max_live_runs?: number | null;
  /** From scheduled_task_cap_exemption: null when not exempt from the per-repo cap. */
  readonly cap_exemption?: string | null;
  /** From scheduled_task_routing_constraints: null when the task declares no Auto routing constraints. */
  readonly routing_constraints_json?: string | null;
  /** From scheduled_task_changed_by: null when who made the latest change is unknown. */
  readonly changed_by_json?: string | null;
  /** From scheduled_task_revision: 0 when the task has not changed since revisions were counted. */
  readonly revision?: number;
}

interface RunRecordRow {
  readonly run_id: string;
  readonly trigger: string;
  readonly scheduled_for: string | null;
  readonly started_at: string;
  readonly completed_at: string | null;
  readonly outcome: string;
  readonly thread_id: string | null;
  readonly error: string | null;
  readonly skip_reason: string | null;
  readonly ran_on: string | null;
  readonly failover_from: string | null;
  readonly failover_to: string | null;
  readonly failover_reason: string | null;
  readonly failover_mcp_servers_json: string | null;
  readonly check_json: string | null;
  readonly usage_limit_json: string | null;
  readonly memory_json: string | null;
  readonly unresolved_fallbacks_json: string | null;
}

/** What a scheduled run is for: the time it serves, and whether it catches up a missed one. */
interface ScheduledFire {
  readonly localFixedTime?: {
    readonly incarnation: string;
    readonly origin: FixedTimeOrigin | null;
    readonly dispatchAt: string;
  };
  readonly scheduledFor: string | null;
  readonly catchUp: boolean;
  /** What the task's run condition answered for this occurrence. */
  readonly check?: ScheduledTaskRunCheck;
  /** How the machines sharing a one-machine task name this occurrence (`occurrenceSlot`). */
  readonly oneMachineSlot?: string;
}

interface RunCheckInProgress {
  readonly startedAt: string;
  readonly scheduledFor: string | null;
}

interface MachineOrderRow extends SharedRevisionRow {
  readonly project_json: string;
  readonly order_json: string;
  readonly witness_environment_id: string | null;
}

const machineOrderFields = (row: MachineOrderRow) => ({
  project: row.project_json,
  order: row.order_json,
  // Null, not absent, so a cleared witness differs from a copy written before witnesses.
  witnessEnvironmentId: row.witness_environment_id,
  revision: { at: row.revision_at, environmentId: row.revision_environment_id },
});

interface SharedRevisionRow {
  readonly revision_at: string;
  readonly revision_environment_id: string;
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

/** Who asks for a change; the service adds when. */
export type ScheduledTaskChanger = Omit<ScheduledTaskChangedBy, "at">;

/** A person in the app: the web, desktop and mobile clients reach the service only over WebSocket. */
export const CHANGED_IN_APP: ScheduledTaskChanger = { kind: "ui", threadId: null };

export class ScheduledTaskService extends Context.Service<
  ScheduledTaskService,
  {
    readonly list: (options?: {
      readonly resolveModels?: boolean;
    }) => Effect.Effect<ScheduledTaskListResult, ScheduledTaskError>;
    readonly subscribeList: () => Stream.Stream<ScheduledTaskListResult, ScheduledTaskError>;
    /** Signals that a task may have changed, without reading the list. Subscribes in the scope. */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>;
    readonly upsert: (
      input: ScheduledTaskUpsertInput,
      by: ScheduledTaskChanger,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly setEnabled: (
      input: ScheduledTaskSetEnabledInput,
      by: ScheduledTaskChanger,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly setPlacement: (
      input: ScheduledTaskSetPlacementInput,
    ) => Effect.Effect<ScheduledTaskSetPlacementResult, ScheduledTaskError>;
    /**
     * Holds or releases a fleet pause on this machine. While any pause holds it, nothing starts
     * here, Run now included; the tasks themselves are left as they are, so a release only lets
     * due work run again. Repeating a call changes nothing more. Returns how many tasks could start
     * afterwards: none while a pause holds.
     */
    readonly holdFleetPause: (input: {
      readonly pauseId: string;
      readonly held: boolean;
    }) => Effect.Effect<{ readonly startableTasks: number }, ScheduledTaskError>;
    /** Stops starting due tasks until `releaseLaunches`, while a returning machine learns of pauses. */
    readonly holdLaunches: Effect.Effect<void>;
    readonly releaseLaunches: Effect.Effect<void>;
    /**
     * Pausing turns off the listed tasks that are on and in a group, and marks them; resuming
     * turns back on only marked ones, leaving any that can no longer run off and saying why.
     */
    readonly setGroupPaused: (
      input: ScheduledTaskSetGroupPausedInput,
      by: ScheduledTaskChanger,
    ) => Effect.Effect<ScheduledTaskSetGroupPausedResult, ScheduledTaskError>;
    /**
     * Changes only a task's group (null clears it).
     * It never turns a task on or off or runs it.
     */
    readonly setGroup: (
      input: ScheduledTaskSetGroupInput,
      by: ScheduledTaskChanger,
    ) => Effect.Effect<void, ScheduledTaskError>;
    readonly reorderPinned: (
      input: ScheduledTaskReorderPinnedInput,
    ) => Effect.Effect<ScheduledTaskReorderPinnedResult, ScheduledTaskError>;
    readonly setFollowsDefaultModel: (
      input: ScheduledTaskSetFollowsDefaultModelInput,
      by: ScheduledTaskChanger,
    ) => Effect.Effect<ScheduledTaskSetFollowsDefaultModelResult, ScheduledTaskError>;
    readonly delete: (
      input: ScheduledTaskDeleteInput,
    ) => Effect.Effect<ScheduledTaskDeleteResult, ScheduledTaskError>;
    /**
     * This machine's shared tasks as copies for `forEnvironmentId`, which gets none that exclude
     * it. With `recordPuller`, for a caller proven to be that machine, it is recorded as one that
     * receives them, which a task may then leave out.
     */
    readonly sharedCopies: (
      forEnvironmentId: EnvironmentId,
      options: { readonly recordPuller: boolean; readonly supportsDrainCapExemption?: boolean },
    ) => Effect.Effect<OrchestratorMcpSharedScheduledTasksResult, ScheduledTaskError>;
    readonly sharedActivity: (
      id: ScheduledTaskId,
    ) => Effect.Effect<OrchestratorMcpSharedTaskActivityResult, ScheduledTaskError>;
    /**
     * Machines a shared task in this project reaches without a link from here: those in the
     * project's machine order, and those that pulled shared tasks from here in the last 30 days.
     */
    readonly knownMachineIds: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<EnvironmentId>, ScheduledTaskError>;
    /**
     * This machine's record of which machine holds one occurrence of a one-machine task. `by`
     * claims it for itself when free, or from `replaces` when that is another machine whose own
     * copy agreed first, or this machine that gave the occurrence up or whose run of it failed in
     * a chat. `by` hands on only a claim it holds here. Returns the holder after the call.
     */
    readonly claimOccurrence: (input: {
      readonly taskId: ScheduledTaskId;
      /** An ISO time; a fixed time's has no offset and is read in this machine's zone. */
      readonly occurrence: string;
      readonly holder: EnvironmentId;
      readonly replaces: EnvironmentId | null;
      /** The machine asking. */
      readonly by: EnvironmentId;
      /** This machine's last run failed and nobody stopped it. */
      readonly lastRunFailed?: boolean;
    }) => Effect.Effect<EnvironmentId, ScheduledTaskError>;
    /** Brings this machine's copy of a shared task up to a newer revision; an older one changes nothing. */
    readonly applyShared: (
      input: ScheduledTaskApplySharedInput,
    ) => Effect.Effect<ScheduledTaskApplySharedResult, ScheduledTaskError>;
    /**
     * The agent of a scheduled run reports how that occurrence ended. The occurrence is the thread's
     * latest run; its report is final, so a later turn or chat cannot change it. `incomplete` makes
     * the occurrence failed, and the task's last run too while it is still the latest.
     */
    readonly reportRunResult: (input: {
      readonly threadId: ThreadId;
      readonly outcome: "completed" | "incomplete" | "no_work";
      readonly summary: string;
    }) => Effect.Effect<ScheduledTaskId, ScheduledTaskError>;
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
    ) => Effect.Effect<
      ScheduledTaskRunNowResult & { readonly threadId: ThreadId | null },
      ScheduledTaskError
    >;
    /**
     * How many of the task's runs here still work, delegated tasks included. Null for a task its
     * live-run limit does not apply to: one bound to a thread, run once or by a webhook.
     */
    readonly liveRuns: (task: ScheduledTask) => Effect.Effect<number | null, ScheduledTaskError>;
    /** The task's recent runs, newest first, including fires that failed or were skipped. */
    readonly listRuns: (
      input: ScheduledTaskListRunsInput,
    ) => Effect.Effect<ScheduledTaskListRunsResult, ScheduledTaskError>;
    /**
     * Set once memory has refused every scheduled start here for an hour and still reads short,
     * so a person learns of it even while the runs that would report it are refused too.
     */
    readonly memoryStarvation: Effect.Effect<MemoryStarvation | null, ScheduledTaskError>;
    /** Each task's occurrences here by outcome and skip reason; a task with none in 30 days is left out. */
    readonly recentRunCounts: () => Effect.Effect<
      ReadonlyMap<ScheduledTaskId, ScheduledTaskRecentRunCounts>,
      ScheduledTaskError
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

function taskError(
  message: string,
  input?: { taskId?: ScheduledTaskId | undefined; cause?: unknown },
) {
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

/** A catch-up run launches under the key of the scheduled fire it makes up. */
const launchKey = (runRecordId: string) => runRecordId.replace(/:catch_up$/, ":scheduled");
const promptMessageId = (fireKey: string) => MessageId.make(`scheduled-task-message:${fireKey}`);

const localNow = DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);

interface OneMachineWatch {
  /** The machine that holds the occurrence. */
  readonly environmentId: EnvironmentId;
  /** Its run ended unfinished, and this machine waits for nearer machines to take over. */
  readonly ended: boolean;
}

interface OneMachinePlan {
  /** Every machine with a copy this one knows of: the stored order, then the rest. */
  readonly order: ReadonlyArray<EnvironmentId>;
  /**
   * The stored order's machines that keep a copy, and its witness whether or not it does, alike on
   * every machine; they hold the claims.
   */
  readonly members: ReadonlyArray<EnvironmentId>;
  /** A member whose copy counts twice and breaks ties; null: none. */
  readonly witness: EnvironmentId | null;
  readonly rank: number;
}

/**
 * Whether the claim copies `held` are a quorum of the members: more than half the votes, or half
 * with the tie-breaker. The witness has two votes and breaks ties; without one, every member has
 * one and the first breaks ties. Two disjoint sets can't both reach it, and each copy names one
 * holder, so no two machines both hold an occurrence.
 */
export const holdsQuorum = (
  members: ReadonlyArray<EnvironmentId>,
  witness: EnvironmentId | null,
  held: ReadonlySet<EnvironmentId>,
) => {
  // An order an older version stored may repeat a machine; each machine votes once.
  const unique = [...new Set(members)];
  if (unique.length === 0) return false;
  const counted = witness !== null && unique.includes(witness) ? witness : null;
  const votes = (id: EnvironmentId) => (id === counted ? 2 : 1);
  const total = unique.reduce((sum, id) => sum + votes(id), 0);
  const count = unique.reduce((sum, id) => sum + (held.has(id) ? votes(id) : 0), 0);
  return count * 2 > total || (count * 2 === total && held.has(counted ?? unique[0]!));
};

type NextRunTask = Pick<ScheduledTask, "enabled" | "schedule"> &
  Partial<Pick<ScheduledTask, "createdAt" | "shared">>;

/** Every copy of a one-machine interval task runs the same slots, counted from its creation. */
function hasAlignedSlots(task: Pick<NextRunTask, "schedule" | "shared">): boolean {
  return task.schedule.type === "interval" && task.shared?.runOn === "one";
}

function nextRunAt(task: NextRunTask, from: DateTime.DateTime): string | null {
  if (!task.enabled) return null;
  // Decoded intervals can overflow DateTime; unrepresentable occurrences have no next run.
  try {
    const anchorMs = Date.parse(task.createdAt ?? "");
    const next =
      task.schedule.type === "interval" && hasAlignedSlots(task) && Number.isFinite(anchorMs)
        ? nextAlignedIntervalRunAt(task.schedule.everyMs, anchorMs, from)
        : nextScheduledRunAt(task.schedule, from);
    return next !== null && Number.isFinite(DateTime.toEpochMillis(next)) ? iso(next) : null;
  } catch {
    return null;
  }
}

/**
 * The occurrence a one-machine due time stands for. After a restart forgets a deferral,
 * `next_run_at` holds the time this machine meant to ask again, which is later than it.
 */
function oneMachineOccurrenceMs(task: NextRunTask, due: DateTime.DateTime): number {
  const dueMs = DateTime.toEpochMillis(due);
  const anchorMs = Date.parse(task.createdAt ?? "");
  const latest =
    task.schedule.type === "interval" && hasAlignedSlots(task) && Number.isFinite(anchorMs)
      ? latestAlignedIntervalRunAt(task.schedule.everyMs, anchorMs, due)
      : task.schedule.type === "once"
        ? DateTime.make(task.schedule.runAt).pipe(Option.getOrNull)
        : (latestMissedFixedTimeRun(task.schedule, due)?.at ?? null);
  return latest === null ? dueMs : Math.min(dueMs, DateTime.toEpochMillis(latest));
}

/**
 * Next run after an interrupted run. A one-time task counts from the run's start
 * (`lastRunAt`), so a manual run that began before its time does not use it up.
 */
function nextRunAfterRun(
  task: NextRunTask & Pick<ScheduledTask, "lastRunAt">,
  now: DateTime.DateTime,
): string | null {
  const startedAt =
    task.schedule.type === "once" && task.lastRunAt !== null
      ? DateTime.make(task.lastRunAt)
      : Option.none();
  return nextRunAt(
    task,
    Option.getOrElse(startedAt, () => now),
  );
}

/** An enabled one-time task with a past time would never run, so saving it is an error. */
function passedOnceMessage(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  now: DateTime.DateTime,
): string | undefined {
  return task.enabled && task.schedule.type === "once" && nextRunAt(task, now) === null
    ? "The run time has passed. Pick a time in the future."
    : undefined;
}

function requireFutureOnce(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  now: DateTime.DateTime,
  taskId: ScheduledTaskId,
) {
  const message = passedOnceMessage(task, now);
  return message === undefined ? Effect.void : taskError(message, { taskId });
}

function errorMessage(error: unknown): string {
  const failure = Cause.isCause(error) ? Cause.squash(error) : error;
  return failure instanceof Error ? failure.message : String(failure);
}

function dispatchErrorMessage(cause: Cause.Cause<unknown>): string {
  const failure = Cause.squash(cause);
  // Direct orchestration refusals are user-facing; nested defects can contain private data.
  return isOrchestratorDispatchError(failure) && typeof failure.cause === "string"
    ? (userFacingDispatchErrorMessage(failure.cause) ?? errorMessage(failure))
    : errorMessage(failure);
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
    const shared =
      row.shared_revision_at === undefined
        ? undefined
        : row.shared_revision_at === null
          ? null
          : {
              revision: {
                at: row.shared_revision_at,
                environmentId: row.shared_revision_environment_id,
              },
              project: yield* decodeSharedProjectJson(row.shared_project_json),
              excludedEnvironmentIds: yield* decodeExcludedEnvironmentsJson(
                row.shared_excluded_environment_ids_json,
              ),
              ...(row.shared_run_on === "one" ? { runOn: "one" } : {}),
            };
    const decision =
      row.decision_at === undefined
        ? undefined
        : row.decision_at === null
          ? null
          : {
              at: row.decision_at,
              ranOn: row.decision_ran_on,
              unchecked: yield* decodeUncheckedJson(row.decision_unchecked_json),
              ...(row.decision_unconfirmed === 1 ? { unconfirmed: true } : {}),
              ...(row.decision_other_version === 1 ? { otherVersion: true } : {}),
            };
    return yield* decodeTask({
      id: row.task_id,
      title: row.title,
      ...(row.description_json === null
        ? {}
        : { description: yield* decodeDescriptionJson(row.description_json) }),
      prompt: row.prompt,
      enabled: row.enabled === 1,
      schedule,
      projectId: row.project_id,
      threadId: row.thread_id,
      threadMode: row.thread_mode,
      workspaceStrategy,
      modelSelection,
      ...(row.fallback_model_selections_json == null
        ? {}
        : {
            fallbackModelSelections: yield* decodeFallbackModelSelectionsJson(
              row.fallback_model_selections_json,
            ),
          }),
      runtimeMode: row.runtime_mode,
      interactionMode: row.interaction_mode,
      createdBy: row.created_by,
      creationSource: row.creation_source,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
      ...(row.run_summary_json === undefined
        ? {}
        : { runSummary: yield* decodeRunSummary(row.run_summary_json) }),
      lastRunStatus: row.last_run_status,
      lastRunError: row.last_run_error,
      runCount: row.run_count,
      ...(webhook === undefined ? {} : { webhook }),
      ...(row.placement === undefined ? {} : { placement: row.placement }),
      ...(row.pinned_at === undefined ? {} : { pinnedAt: row.pinned_at }),
      ...(row.pin_order_key === undefined ? {} : { pinOrderKey: row.pin_order_key }),
      ...(row.pin_ordered_at === undefined ? {} : { pinOrderedAt: row.pin_ordered_at }),
      ...(row.last_run_thread_id === undefined ? {} : { lastRunThreadId: row.last_run_thread_id }),
      ...(row.follows_default_model === undefined
        ? {}
        : { followsDefaultModel: row.follows_default_model === 1 }),
      ...(shared === undefined ? {} : { shared }),
      ...(decision === undefined ? {} : { lastOneMachineDecision: decision }),
      ...(row.catch_up_missed_run === undefined
        ? {}
        : {
            catchUpMissedRun:
              row.catch_up_missed_run === null
                ? defaultCatchUpMissedRun(schedule)
                : row.catch_up_missed_run === 1,
          }),
      ...(row.run_condition_json === undefined
        ? {}
        : {
            runCondition:
              row.run_condition_json === null
                ? null
                : yield* decodeRunConditionJson(row.run_condition_json),
          }),
      ...(row.no_work_skip_json === undefined
        ? {}
        : {
            lastNoWorkSkip:
              row.no_work_skip_json === null
                ? null
                : yield* decodeNoWorkSkipJson(row.no_work_skip_json),
          }),
      ...(row.failing_check_json === undefined
        ? {}
        : {
            failingCheck:
              row.failing_check_json === null
                ? null
                : yield* decodeFailingCheckJson(row.failing_check_json),
          }),
      ...(row.last_run_trigger === null ? {} : { lastRunScheduledFor: row.last_run_scheduled_for }),
      ...(row.prompt_file_path === undefined
        ? {}
        : {
            promptFile:
              row.prompt_file_path === null
                ? null
                : {
                    path: row.prompt_file_path,
                    lastRead:
                      row.prompt_file_read_at == null
                        ? null
                        : {
                            at: row.prompt_file_read_at,
                            ref: row.prompt_file_ref,
                            commit: row.prompt_file_commit,
                          },
                  },
          }),
      ...(row.group_label === undefined ? {} : { group: row.group_label }),
      ...(row.paused_with_group === 1 && row.enabled !== 1 ? { pausedWithGroup: true } : {}),
      ...(row.delegate_providers_json === undefined
        ? {}
        : {
            delegateProviders:
              row.delegate_providers_json === null
                ? []
                : yield* decodeDelegateProvidersJson(row.delegate_providers_json),
          }),
      ...(row.max_live_runs === undefined
        ? {}
        : { maxLiveRuns: row.max_live_runs ?? DEFAULT_SCHEDULED_TASK_MAX_LIVE_RUNS }),
      ...(row.cap_exemption === undefined
        ? {}
        : {
            capExemption:
              row.cap_exemption === null
                ? null
                : Option.getOrNull(decodeCapExemption(row.cap_exemption)),
          }),
      ...(row.routing_constraints_json === undefined
        ? {}
        : {
            routingConstraints:
              row.routing_constraints_json === null
                ? null
                : Option.getOrNull(decodeRoutingConstraintsJson(row.routing_constraints_json)),
          }),
      ...(row.changed_by_json === undefined
        ? {}
        : {
            changedBy:
              row.changed_by_json === null ? null : yield* decodeChangedByJson(row.changed_by_json),
          }),
      ...(row.revision === undefined ? {} : { revision: row.revision }),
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
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<ScheduledTaskRow>`
    SELECT * FROM scheduled_tasks
    WHERE enabled = 1 AND next_run_at IS NOT NULL
      AND next_run_at <= ${iso(now)} AND last_run_status <> 'running'
    ORDER BY COALESCE(repo_wait_since, next_run_at), task_id
  `.pipe(NodeSqliteClient.readOnly);
  const tasks: DueTask[] = [];
  for (const row of rows) {
    const decoded = yield* Effect.result(decodeRow(row));
    if (Result.isSuccess(decoded)) {
      const task = decoded.success;
      // next_run_at is freeform; skip unparseable values before they defect the poll.
      if (task.nextRunAt === null || Option.isSome(DateTime.make(task.nextRunAt))) {
        tasks.push({
          ...task,
          incarnation: row.incarnation_id ?? task.createdAt,
          usageHold: row.usage_hold_json ?? null,
        });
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
    const hereEnvironmentId = yield* ServerEnvironment.ServerEnvironmentIdentity.pipe(
      Effect.flatMap((identity) => identity.getEnvironmentId),
    );
    const peerCheck = yield* SharedTaskPeerCheck.SharedTaskPeerCheck;
    const runConditionCheck = yield* RunConditionCheck.RunConditionCheck;
    const promptFiles = yield* PromptFileReader.PromptFileReader;
    const projects = yield* ProjectService.ProjectService;
    const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
    const random = yield* SecureRandom.SecureRandom;
    const digest = yield* Digest.Digest;
    const mac = yield* Mac.Mac;
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const serviceScope = yield* Effect.scope;
    const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const secretRequests = yield* SecretRequests.SecretRequests;
    const scheduler = yield* Scheduler.Scheduler;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    // Optional so tests without accounts run every launch on the task's own account.
    const accountRouting = yield* Effect.serviceOption(AccountRouting.AccountRouting);
    const repoConcurrencyAdmission = yield* Effect.serviceOption(
      RepoConcurrencyAdmission.RepoConcurrencyAdmission,
    );
    const quotaRouting = Option.getOrUndefined(yield* Effect.serviceOption(AutoQuotaRouting));
    const memoryAdmission = yield* MemoryAdmission.MemoryAdmission;
    const journal = yield* LaunchJournal.LaunchJournal;
    const readWebhookOrigin = yield* ScheduledTaskWebhookOrigin;
    const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
    const webhookPolicyOrganization = ManagedPolicy.deniedBy(managedPolicy, "webhookTasks");
    // Existing webhook tasks stay stored but report why they do not run.
    const webhookPolicyBlock =
      webhookPolicyOrganization === undefined
        ? undefined
        : managedPolicyDeniedMessage(webhookPolicyOrganization, "webhook tasks");
    const withPolicy = (task: ScheduledTask): ScheduledTask =>
      webhookPolicyBlock !== undefined && task.schedule.type === "webhook"
        ? { ...task, blockedByPolicy: webhookPolicyBlock }
        : task;
    const webhookPermits = yield* Ref.make<ReadonlyMap<ScheduledTaskId, Semaphore.Semaphore>>(
      new Map(),
    );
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
    // Tasks whose run condition is running, when it started and the occurrence it is for.
    const runChecks = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RunCheckInProgress>>(new Map());
    // Scheduled runs that read their prompt file in the background, claimed before they start.
    const backgroundRuns = yield* Ref.make<ReadonlySet<ScheduledTaskId>>(new Set());
    const withRunCheck =
      (checks: ReadonlyMap<ScheduledTaskId, RunCheckInProgress>) =>
      (task: ScheduledTask): ScheduledTask => {
        const check = checks.get(task.id);
        return {
          ...task,
          runCheckStartedAt: check?.startedAt ?? null,
          runCheckScheduledFor: check?.scheduledFor ?? null,
        };
      };
    // A restart forgets these, which only costs a one-machine task one more wait for its turn.
    const oneMachineDeferrals = yield* Ref.make<
      ReadonlyMap<
        ScheduledTaskId,
        {
          readonly occurrenceDueMs: number;
          readonly deferredTo: string;
          readonly catchUp: boolean;
          /** The machine whose run of this occurrence was still going at the last check. */
          readonly watching: OneMachineWatch | null;
        }
      >
    >(new Map());
    // Notifications re-emit the full list; slow subscribers need only the newest dirty signal.
    const changesPubSub = yield* PubSub.sliding<void>(1);
    const dueTasks = DueHint.make();
    const launchesHeld = yield* Ref.make(false);
    // When the oldest fleet pause holding this machine began; null while none does. It mirrors
    // scheduled_task_fleet_holds, which only holdFleetPause writes, under fleetHoldLock.
    const fleetHeldSince = yield* Ref.make<string | null>(null);
    const fleetHoldLock = yield* Semaphore.make(1);
    const isFleetHeld = Ref.get(fleetHeldSince).pipe(Effect.map((since) => since !== null));
    const pendingWebhooks = DueHint.make();
    // Every scheduled_tasks write that can change next_run_at, enabled or run state notifies.
    const notifyChanged = dueTasks.invalidate.pipe(
      Effect.andThen(PubSub.publish(changesPubSub, undefined)),
      Effect.asVoid,
    );

    // Not a numbered migration: this fork's ids would collide with upstream's, and an
    // upstream rebuild of scheduled_tasks would drop fork-only columns.
    yield* sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_sidebar (
        task_id TEXT PRIMARY KEY,
        pinned_at TEXT,
        last_run_thread_id TEXT,
        pin_order_key TEXT
      )
    `;
    const sidebarColumns = yield* sql<{ name: string }>`PRAGMA table_info(scheduled_task_sidebar)`;
    if (!sidebarColumns.some((column) => column.name === "pin_order_key")) {
      yield* sql`ALTER TABLE scheduled_task_sidebar ADD COLUMN pin_order_key TEXT`;
    }
    if (!sidebarColumns.some((column) => column.name === "placement")) {
      yield* sql`ALTER TABLE scheduled_task_sidebar ADD COLUMN placement TEXT`;
    }
    if (!sidebarColumns.some((column) => column.name === "pin_ordered_at")) {
      yield* sql`ALTER TABLE scheduled_task_sidebar ADD COLUMN pin_ordered_at TEXT`;
    }
    yield* sql`
      UPDATE scheduled_task_sidebar SET placement = 'pinned'
      WHERE placement IS NULL AND pinned_at IS NOT NULL
    `;
    // A row means the task runs the scheduled tasks default model instead of its own.
    yield* sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_default_model (task_id TEXT PRIMARY KEY)
    `;

    // A shared task keeps its sync metadata here, off scheduled_tasks, for the same reason.
    yield* sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_shared (
        task_id TEXT PRIMARY KEY,
        revision_at TEXT NOT NULL,
        revision_environment_id TEXT NOT NULL,
        project_json TEXT NOT NULL,
        excluded_environment_ids_json TEXT NOT NULL,
        run_on TEXT NOT NULL DEFAULT 'every'
      )
    `;
    // One-time data changes this machine has made, by name.
    yield* sql`CREATE TABLE IF NOT EXISTS scheduled_task_upgrades (name TEXT PRIMARY KEY)`;
    // The machines a project's one-machine tasks try in order; synced like a shared task.
    yield* sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_project_machine_orders (
        project_key TEXT PRIMARY KEY,
        project_json TEXT NOT NULL,
        order_json TEXT NOT NULL,
        revision_at TEXT NOT NULL,
        revision_environment_id TEXT NOT NULL
      )
    `;
    const machineOrderColumns = (yield* sql<{
      name: string;
    }>`PRAGMA table_info(scheduled_task_project_machine_orders)`).map((column) => column.name);
    if (!machineOrderColumns.includes("witness_environment_id")) {
      yield* sql`ALTER TABLE scheduled_task_project_machine_orders ADD COLUMN witness_environment_id TEXT`;
    }
    yield* sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_one_machine_decision (
        task_id TEXT PRIMARY KEY,
        decided_at TEXT NOT NULL,
        ran_on TEXT,
        unchecked_json TEXT NOT NULL
      )
    `;
    const decisionColumns = (yield* sql<{
      name: string;
    }>`PRAGMA table_info(scheduled_task_one_machine_decision)`).map((column) => column.name);
    if (!decisionColumns.includes("unconfirmed")) {
      yield* sql`ALTER TABLE scheduled_task_one_machine_decision ADD COLUMN unconfirmed INTEGER NOT NULL DEFAULT 0`;
    }
    if (!decisionColumns.includes("other_version")) {
      yield* sql`ALTER TABLE scheduled_task_one_machine_decision ADD COLUMN other_version INTEGER NOT NULL DEFAULT 0`;
    }
    // Which machine holds an occurrence of a one-machine task. Every machine keeps a copy, so one
    // that cannot reach the holder still learns of it from the others.
    yield* sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_occurrence_claims (
        task_id TEXT NOT NULL,
        occurrence_at TEXT NOT NULL,
        holder_environment_id TEXT NOT NULL,
        claimed_at TEXT NOT NULL,
        PRIMARY KEY (task_id, occurrence_at)
      )
    `;
    // The latest time a fixed-time run came due while an update drained; it holds the occurrence at
    // or before then. The install restarts the server, so the hold outlives the drain and the run
    // starts after it however late. It lasts while the task's next_run_at is next_run_at: a check a
    // restart cut asks again, a one-machine turn moves it along, and a run, skip or edit ends it.
    yield* sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_drain_holds (
        task_id TEXT PRIMARY KEY,
        held_at TEXT NOT NULL,
        next_run_at TEXT NOT NULL
      )
    `;
    yield* sql`
      DELETE FROM scheduled_task_drain_holds
      WHERE NOT EXISTS (
        SELECT 1 FROM scheduled_tasks t
        WHERE t.task_id = scheduled_task_drain_holds.task_id
          AND t.next_run_at = scheduled_task_drain_holds.next_run_at
      )
    `;
    // A row means the task's own catch-up choice; without one it follows its schedule's default.
    yield* sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_catch_up (
        task_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL
      )
    `;
    // A row names the task's group. paused_with_group marks a task its group's pause turned off,
    // so resuming the group turns back on only those.
    yield* sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_group (
        task_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        paused_with_group INTEGER NOT NULL DEFAULT 0
      )
    `;
    // One row per fleet pause holding this machine. While any is held nothing starts here. The
    // tasks are not touched: their rows and shared revisions are what other machines run by.
    yield* sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_fleet_holds (
        pause_id TEXT PRIMARY KEY,
        held_at TEXT NOT NULL
      )
    `;
    // Stats read every task's runs in a time window, and history keeps 90 days of them.
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_started
      ON scheduled_task_runs(started_at)
    `;
    // Machines that pulled shared tasks from here: copies reach them though no link from here does.
    yield* sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_shared_pullers (
        environment_id TEXT PRIMARY KEY,
        pulled_at TEXT NOT NULL
      )
    `;
    // A row means each run reads its prompt from this file; `prompt` keeps the text last read.
    yield* sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_prompt_files (
        task_id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        read_at TEXT,
        ref TEXT,
        commit_sha TEXT
      )
    `;
    // A row lists the providers the task delegates to; without one it needs none.
    yield* sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_delegate_providers (
        task_id TEXT PRIMARY KEY,
        providers_json TEXT NOT NULL
      )
    `;
    // A row holds a live-run limit other than the default.
    yield* sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_live_run_limit (
        task_id TEXT PRIMARY KEY,
        max_live_runs INTEGER NOT NULL
      )
    `;
    // A row marks a task exempt from the per-repository concurrent implementation thread cap.
    yield* sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_cap_exemption (
        task_id TEXT PRIMARY KEY,
        exemption TEXT NOT NULL
      )
    `;
    // A row stores declarative Auto routing constraints (tier floor, vendor exclusion) for a task.
    yield* sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_routing_constraints (
        task_id TEXT PRIMARY KEY,
        constraints_json TEXT NOT NULL
      )
    `;
    // Who made a task's latest change. Tasks changed before this table existed have no row, so
    // their author reads as unknown rather than a guess.
    yield* sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_changed_by (
        task_id TEXT PRIMARY KEY,
        changed_by_json TEXT NOT NULL
      )
    `;
    // Counts each change to a task's configuration, so an edit can tell that the task moved on
    // since it was read. A task changed before this table existed has no row and reads as 0.
    yield* sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_revision (
        task_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL
      )
    `;
    const taskColumns = yield* sql<{ name: string }>`PRAGMA table_info(scheduled_tasks)`;
    if (!taskColumns.some((column) => column.name === "fallback_model_selections_json")) {
      yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN fallback_model_selections_json TEXT`;
    }
    if (!taskColumns.some((column) => column.name === "incarnation_id")) {
      yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN incarnation_id TEXT`;
    }
    if (!taskColumns.some((column) => column.name === "usage_hold_json")) {
      yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN usage_hold_json TEXT`;
    }
    // A hold only belongs to the cursor that installed it. Clear it when any writer advances.
    yield* sql`CREATE TRIGGER IF NOT EXISTS scheduled_task_clear_usage_hold
      AFTER UPDATE OF next_run_at ON scheduled_tasks
      WHEN NEW.usage_hold_json IS NOT NULL AND NEW.next_run_at IS NOT OLD.next_run_at
        AND NEW.next_run_at IS NOT (CASE WHEN json_valid(NEW.usage_hold_json)
          THEN json_extract(NEW.usage_hold_json, '$.until') END)
      BEGIN UPDATE scheduled_tasks SET usage_hold_json = NULL WHERE task_id = NEW.task_id; END`;
    const runColumns = yield* sql<{ name: string }>`PRAGMA table_info(scheduled_task_runs)`;
    if (!runColumns.some((column) => column.name === "usage_limit_json")) {
      yield* sql`ALTER TABLE scheduled_task_runs ADD COLUMN usage_limit_json TEXT`;
    }
    if (!runColumns.some((column) => column.name === "memory_json")) {
      yield* sql`ALTER TABLE scheduled_task_runs ADD COLUMN memory_json TEXT`;
    }
    // Recovery compares the original folder of runs cut on older builds before deleting an unused chat.
    if (!runColumns.some((column) => column.name === "chat_folder")) {
      yield* sql`ALTER TABLE scheduled_task_runs ADD COLUMN chat_folder TEXT`;
    }
    if (!runColumns.some((column) => column.name === "unresolved_fallbacks_json")) {
      yield* sql`ALTER TABLE scheduled_task_runs ADD COLUMN unresolved_fallbacks_json TEXT`;
    }
    yield* sql`
      UPDATE scheduled_task_runs SET skip_reason = 'live_run_limit'
      WHERE skip_reason = 'last_run_working'
    `;
    // Each task's occurrences by the UTC day they started, outcome and skip reason ('' for none).
    // Run history drops all but the newest skips, so idle runs are counted here, by triggers that
    // see every run row written or settled, an older build's too; history's pruning is not counted.
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const existed = yield* sql`
          SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'scheduled_task_daily_counts'
        `;
        if (existed.length === 0) {
          // Day first: the prune and the recent counts each read a range of days.
          yield* sql`
            CREATE TABLE scheduled_task_daily_counts (
              task_id TEXT NOT NULL,
              day TEXT NOT NULL,
              outcome TEXT NOT NULL,
              skip_reason TEXT NOT NULL,
              count INTEGER NOT NULL,
              PRIMARY KEY (day, task_id, outcome, skip_reason)
            ) WITHOUT ROWID
          `;
          // The runs history still holds are all there is to count from before the table.
          yield* sql`
            INSERT INTO scheduled_task_daily_counts (task_id, day, outcome, skip_reason, count)
            SELECT task_id, substr(started_at, 1, 10), outcome, coalesce(skip_reason, ''), count(*)
            FROM scheduled_task_runs WHERE outcome <> 'running'
            GROUP BY 1, 2, 3, 4
          `;
        }
        // Recreated each start, so a changed definition replaces the stored one.
        yield* sql`DROP TRIGGER IF EXISTS scheduled_task_runs_count_insert`;
        yield* sql`DROP TRIGGER IF EXISTS scheduled_task_runs_count_update`;
        yield* sql`DROP TRIGGER IF EXISTS scheduled_tasks_count_delete`;
        yield* sql`
          CREATE TRIGGER scheduled_task_runs_count_insert
          AFTER INSERT ON scheduled_task_runs
          WHEN NEW.outcome <> 'running'
          BEGIN
            INSERT INTO scheduled_task_daily_counts (task_id, day, outcome, skip_reason, count)
            VALUES (NEW.task_id, substr(NEW.started_at, 1, 10), NEW.outcome,
              coalesce(NEW.skip_reason, ''), 1)
            ON CONFLICT (day, task_id, outcome, skip_reason) DO UPDATE SET count = count + 1;
          END
        `;
        yield* sql`
          CREATE TRIGGER scheduled_task_runs_count_update
          AFTER UPDATE OF task_id, started_at, outcome, skip_reason ON scheduled_task_runs
          WHEN OLD.task_id IS NOT NEW.task_id OR OLD.started_at IS NOT NEW.started_at
            OR OLD.outcome IS NOT NEW.outcome OR OLD.skip_reason IS NOT NEW.skip_reason
          BEGIN
            UPDATE scheduled_task_daily_counts SET count = count - 1
            WHERE OLD.outcome <> 'running' AND task_id = OLD.task_id
              AND day = substr(OLD.started_at, 1, 10) AND outcome = OLD.outcome
              AND skip_reason = coalesce(OLD.skip_reason, '');
            INSERT INTO scheduled_task_daily_counts (task_id, day, outcome, skip_reason, count)
            SELECT NEW.task_id, substr(NEW.started_at, 1, 10), NEW.outcome,
              coalesce(NEW.skip_reason, ''), 1
            WHERE NEW.outcome <> 'running'
            ON CONFLICT (day, task_id, outcome, skip_reason) DO UPDATE SET count = count + 1;
          END
        `;
        // A trigger, so a task an older build deletes leaves no counts for a new task of its id.
        yield* sql`
          CREATE TRIGGER scheduled_tasks_count_delete
          AFTER DELETE ON scheduled_tasks
          BEGIN
            DELETE FROM scheduled_task_daily_counts WHERE task_id = OLD.task_id;
          END
        `;
        // The rename above moved the counts of the skips history still holds; this moves the rest,
        // such as those an older build recorded and then pruned.
        yield* sql`
          INSERT INTO scheduled_task_daily_counts (task_id, day, outcome, skip_reason, count)
          SELECT task_id, day, outcome, 'live_run_limit', count FROM scheduled_task_daily_counts
          WHERE skip_reason = 'last_run_working'
          ON CONFLICT (day, task_id, outcome, skip_reason) DO UPDATE
            SET count = count + excluded.count
        `;
        yield* sql`DELETE FROM scheduled_task_daily_counts WHERE skip_reason = 'last_run_working'`;
      }),
    );
    // Outlives the task so a stale copy on another machine is removed, not restored.
    yield* sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_shared_deletions (
        task_id TEXT PRIMARY KEY,
        revision_at TEXT NOT NULL,
        revision_environment_id TEXT NOT NULL
      )
    `;

    const readSettings = serverSettings.getSettings.pipe(
      Effect.mapError((cause) => taskError("Could not read server settings.", { cause })),
    );
    // Clients show, and runs launch, the model a following task will run, so resolve it on read.
    const withDefaultModel =
      (settings: ServerSettingsValue) =>
      (task: ScheduledTask): ScheduledTask =>
        task.followsDefaultModel === true
          ? {
              ...task,
              modelSelection:
                resolveScheduledTaskDefaultModelSelection(settings, task.projectId) ??
                task.modelSelection,
            }
          : task.modelSelection.quotaAwareAuto !== true &&
              task.shared != null &&
              (!resolveProjectProviderInstanceEnabled(
                settings,
                task.projectId,
                task.modelSelection.instanceId,
              ) ||
                !isProviderInstanceBackgroundAllowed(settings, task.modelSelection.instanceId))
            ? // Another machine's or interactive-only account: the task keeps its own model, runs use the default here.
              { ...task, modelUnavailableHere: true }
            : task;
    const launchModelSelection = (settings: ServerSettingsValue, task: ScheduledTask) =>
      task.modelSelection.quotaAwareAuto !== true && task.modelUnavailableHere === true
        ? (resolveScheduledTaskDefaultModelSelection(settings, task.projectId) ??
          task.modelSelection)
        : task.modelSelection;

    // This machine's newest checks: a one-machine skip records another machine's answer, with `ran_on`.
    const latestLocalChecks = (taskId: ScheduledTaskId | Statement.Fragment) => sql`
      SELECT run_id, started_at, check_json FROM scheduled_task_runs
      WHERE task_id = ${taskId} AND check_json IS NOT NULL AND ran_on IS NULL
      ORDER BY started_at DESC, run_id DESC
      LIMIT ${RUN_CONDITION_FAILING_STREAK}
    `;
    // Memory refuses only scheduled occurrences, so any of those that did not skip got past it.
    const lastScheduledStart = sql`
      SELECT COALESCE(MAX(runs.started_at), '') FROM scheduled_task_runs runs
      WHERE runs.outcome <> 'skipped' AND runs.trigger IN ('scheduled', 'catch_up')
    `;
    // History keeps only a task's newest refusals, and the memory notice dates a streak from its first.
    const firstMemoryRefusalSinceStart = (taskId: ScheduledTaskId) => sql`
      SELECT run_id FROM scheduled_task_runs
      WHERE task_id = ${taskId} AND skip_reason = 'memory' AND started_at > (${lastScheduledStart})
      ORDER BY started_at, run_id
      LIMIT 1
    `;
    const failingCheckColumn = sql`(
      SELECT CASE WHEN COUNT(*) = ${RUN_CONDITION_FAILING_STREAK}
          AND SUM(json_extract(latest.check_json, '$.outcome') = 'failed') = COUNT(*)
        THEN json_extract(json_group_array(
          json_object('at', latest.started_at, 'check', json(latest.check_json))
          ORDER BY latest.started_at DESC, latest.run_id DESC
        ), '$[0]') END
      FROM (${latestLocalChecks(sql`scheduled_tasks.task_id`)}) latest
      WHERE EXISTS (SELECT 1 FROM scheduled_task_run_conditions rc
        WHERE rc.task_id = scheduled_tasks.task_id)
    )`;

    // oxlint-disable-next-line t3code/require-json-wrapped-subquery -- lastSucceededAt is a timestamp string, not nested JSON.
    const runSummaryColumn = sql`(
      SELECT json_object(
        'latestAt', max(recent.started_at),
        'lastSucceededAt', (SELECT r.started_at FROM scheduled_task_runs r
          WHERE r.task_id = scheduled_tasks.task_id AND r.outcome = 'succeeded'
          ORDER BY r.started_at DESC LIMIT 1),
        'outcomes', json_group_array(recent.outcome ORDER BY recent.started_at DESC, recent.run_id DESC)
      ) FROM (
        SELECT started_at, run_id, outcome FROM scheduled_task_runs
        WHERE task_id = scheduled_tasks.task_id
        ORDER BY started_at DESC, run_id DESC LIMIT ${SCHEDULED_TASK_OUTCOME_LIMIT}
      ) recent
    ) AS run_summary_json,`;

    const selectAllRows = (includeSummary = false) =>
      sql<ScheduledTaskRow>`
      SELECT
        ${includeSummary ? runSummaryColumn : sql``}
        task_id,
        last_run_id,
        title,
        description_json,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        workspace_strategy_json,
        model_selection_json,
        fallback_model_selections_json,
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
        last_run_trigger,
        last_run_scheduled_for,
        run_count,
        webhook_token,
        webhook_secret,
        COALESCE((SELECT placement FROM scheduled_task_sidebar s
          WHERE s.task_id = scheduled_tasks.task_id), 'chat') AS placement,
        (SELECT pinned_at FROM scheduled_task_sidebar s
          WHERE s.task_id = scheduled_tasks.task_id) AS pinned_at,
        (SELECT pin_order_key FROM scheduled_task_sidebar s
          WHERE s.task_id = scheduled_tasks.task_id) AS pin_order_key,
        (SELECT pin_ordered_at FROM scheduled_task_sidebar s
          WHERE s.task_id = scheduled_tasks.task_id) AS pin_ordered_at,
        (SELECT last_run_thread_id FROM scheduled_task_sidebar s
          WHERE s.task_id = scheduled_tasks.task_id) AS last_run_thread_id,
        EXISTS (SELECT 1 FROM scheduled_task_default_model d
          WHERE d.task_id = scheduled_tasks.task_id) AS follows_default_model,
        (SELECT revision_at FROM scheduled_task_shared sh
          WHERE sh.task_id = scheduled_tasks.task_id) AS shared_revision_at,
        (SELECT revision_environment_id FROM scheduled_task_shared sh
          WHERE sh.task_id = scheduled_tasks.task_id) AS shared_revision_environment_id,
        (SELECT project_json FROM scheduled_task_shared sh
          WHERE sh.task_id = scheduled_tasks.task_id) AS shared_project_json,
        (SELECT excluded_environment_ids_json FROM scheduled_task_shared sh
          WHERE sh.task_id = scheduled_tasks.task_id) AS shared_excluded_environment_ids_json,
        (SELECT run_on FROM scheduled_task_shared sh
          WHERE sh.task_id = scheduled_tasks.task_id) AS shared_run_on,
        (SELECT decided_at FROM scheduled_task_one_machine_decision od
          WHERE od.task_id = scheduled_tasks.task_id) AS decision_at,
        (SELECT ran_on FROM scheduled_task_one_machine_decision od
          WHERE od.task_id = scheduled_tasks.task_id) AS decision_ran_on,
        (SELECT unchecked_json FROM scheduled_task_one_machine_decision od
          WHERE od.task_id = scheduled_tasks.task_id) AS decision_unchecked_json,
        (SELECT unconfirmed FROM scheduled_task_one_machine_decision od
          WHERE od.task_id = scheduled_tasks.task_id) AS decision_unconfirmed,
        (SELECT other_version FROM scheduled_task_one_machine_decision od
          WHERE od.task_id = scheduled_tasks.task_id) AS decision_other_version,
        (SELECT enabled FROM scheduled_task_catch_up c
          WHERE c.task_id = scheduled_tasks.task_id) AS catch_up_missed_run,
        (SELECT json_object('command', rc.command, 'timeoutSeconds', rc.timeout_seconds)
          FROM scheduled_task_run_conditions rc
          WHERE rc.task_id = scheduled_tasks.task_id) AS run_condition_json,
        (SELECT json_object('at', r.started_at, 'scheduledFor', r.scheduled_for,
            'reason', json_extract(r.check_json, '$.detail'))
          FROM scheduled_task_runs r
          WHERE r.task_id = scheduled_tasks.task_id AND r.skip_reason = 'no_work'
          ORDER BY r.started_at DESC, r.run_id DESC LIMIT 1) AS no_work_skip_json,
        ${failingCheckColumn} AS failing_check_json,
        (SELECT path FROM scheduled_task_prompt_files pf
          WHERE pf.task_id = scheduled_tasks.task_id) AS prompt_file_path,
        (SELECT read_at FROM scheduled_task_prompt_files pf
          WHERE pf.task_id = scheduled_tasks.task_id) AS prompt_file_read_at,
        (SELECT ref FROM scheduled_task_prompt_files pf
          WHERE pf.task_id = scheduled_tasks.task_id) AS prompt_file_ref,
        (SELECT commit_sha FROM scheduled_task_prompt_files pf
          WHERE pf.task_id = scheduled_tasks.task_id) AS prompt_file_commit,
        (SELECT label FROM scheduled_task_group g
          WHERE g.task_id = scheduled_tasks.task_id) AS group_label,
        (SELECT paused_with_group FROM scheduled_task_group g
          WHERE g.task_id = scheduled_tasks.task_id) AS paused_with_group,
        (SELECT providers_json FROM scheduled_task_delegate_providers dp
          WHERE dp.task_id = scheduled_tasks.task_id) AS delegate_providers_json,
        (SELECT max_live_runs FROM scheduled_task_live_run_limit lr
          WHERE lr.task_id = scheduled_tasks.task_id) AS max_live_runs,
        (SELECT exemption FROM scheduled_task_cap_exemption ce
          WHERE ce.task_id = scheduled_tasks.task_id) AS cap_exemption,
        (SELECT constraints_json FROM scheduled_task_routing_constraints rcon
          WHERE rcon.task_id = scheduled_tasks.task_id) AS routing_constraints_json,
        (SELECT changed_by_json FROM scheduled_task_changed_by cb
          WHERE cb.task_id = scheduled_tasks.task_id) AS changed_by_json,
        COALESCE((SELECT revision FROM scheduled_task_revision rv
          WHERE rv.task_id = scheduled_tasks.task_id), 0) AS revision
      FROM scheduled_tasks
      -- Not updated_at: toggles, runs and edits rewrite it, and clients render
      -- this order as-is, so rows would move under the pointer.
      ORDER BY created_at DESC, task_id ASC
    `.pipe(NodeSqliteClient.readOnly);

    const listRows = Effect.fn("ScheduledTaskService.listRows")(function* (resolveModels = true) {
      const rows = yield* selectAllRows(true);
      const origin = yield* readWebhookOrigin;
      const resolveModel = withDefaultModel(yield* readSettings);
      const withCheck = withRunCheck(yield* Ref.get(runChecks));
      return yield* Effect.forEach(
        rows,
        (row) =>
          decodeRow(row, origin).pipe(
            Effect.map((task) =>
              withCheck(resolveModels ? resolveModel(withPolicy(task)) : withPolicy(task)),
            ),
          ),
        { concurrency: 1 },
      );
    });

    const getRows = (id: ScheduledTaskId) =>
      sql<
        ScheduledTaskRow & {
          readonly last_run_webhook_delivery_id: string | null;
          readonly backoff_interval_ms: number | null;
        }
      >`
      SELECT
        task_id,
        last_run_id,
        last_run_webhook_delivery_id,
        backoff_interval_ms,
        title,
        description_json,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        workspace_strategy_json,
        model_selection_json,
        fallback_model_selections_json,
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
        last_run_trigger,
        last_run_scheduled_for,
        run_count,
        webhook_token,
        webhook_secret,
        COALESCE((SELECT placement FROM scheduled_task_sidebar s
          WHERE s.task_id = scheduled_tasks.task_id), 'chat') AS placement,
        (SELECT pinned_at FROM scheduled_task_sidebar s
          WHERE s.task_id = scheduled_tasks.task_id) AS pinned_at,
        (SELECT pin_order_key FROM scheduled_task_sidebar s
          WHERE s.task_id = scheduled_tasks.task_id) AS pin_order_key,
        (SELECT pin_ordered_at FROM scheduled_task_sidebar s
          WHERE s.task_id = scheduled_tasks.task_id) AS pin_ordered_at,
        (SELECT last_run_thread_id FROM scheduled_task_sidebar s
          WHERE s.task_id = scheduled_tasks.task_id) AS last_run_thread_id,
        EXISTS (SELECT 1 FROM scheduled_task_default_model d
          WHERE d.task_id = scheduled_tasks.task_id) AS follows_default_model,
        (SELECT revision_at FROM scheduled_task_shared sh
          WHERE sh.task_id = scheduled_tasks.task_id) AS shared_revision_at,
        (SELECT revision_environment_id FROM scheduled_task_shared sh
          WHERE sh.task_id = scheduled_tasks.task_id) AS shared_revision_environment_id,
        (SELECT project_json FROM scheduled_task_shared sh
          WHERE sh.task_id = scheduled_tasks.task_id) AS shared_project_json,
        (SELECT excluded_environment_ids_json FROM scheduled_task_shared sh
          WHERE sh.task_id = scheduled_tasks.task_id) AS shared_excluded_environment_ids_json,
        (SELECT run_on FROM scheduled_task_shared sh
          WHERE sh.task_id = scheduled_tasks.task_id) AS shared_run_on,
        (SELECT decided_at FROM scheduled_task_one_machine_decision od
          WHERE od.task_id = scheduled_tasks.task_id) AS decision_at,
        (SELECT ran_on FROM scheduled_task_one_machine_decision od
          WHERE od.task_id = scheduled_tasks.task_id) AS decision_ran_on,
        (SELECT unchecked_json FROM scheduled_task_one_machine_decision od
          WHERE od.task_id = scheduled_tasks.task_id) AS decision_unchecked_json,
        (SELECT unconfirmed FROM scheduled_task_one_machine_decision od
          WHERE od.task_id = scheduled_tasks.task_id) AS decision_unconfirmed,
        (SELECT other_version FROM scheduled_task_one_machine_decision od
          WHERE od.task_id = scheduled_tasks.task_id) AS decision_other_version,
        (SELECT enabled FROM scheduled_task_catch_up c
          WHERE c.task_id = scheduled_tasks.task_id) AS catch_up_missed_run,
        (SELECT json_object('command', rc.command, 'timeoutSeconds', rc.timeout_seconds)
          FROM scheduled_task_run_conditions rc
          WHERE rc.task_id = scheduled_tasks.task_id) AS run_condition_json,
        (SELECT json_object('at', r.started_at, 'scheduledFor', r.scheduled_for,
            'reason', json_extract(r.check_json, '$.detail'))
          FROM scheduled_task_runs r
          WHERE r.task_id = scheduled_tasks.task_id AND r.skip_reason = 'no_work'
          ORDER BY r.started_at DESC, r.run_id DESC LIMIT 1) AS no_work_skip_json,
        ${failingCheckColumn} AS failing_check_json,
        (SELECT path FROM scheduled_task_prompt_files pf
          WHERE pf.task_id = scheduled_tasks.task_id) AS prompt_file_path,
        (SELECT read_at FROM scheduled_task_prompt_files pf
          WHERE pf.task_id = scheduled_tasks.task_id) AS prompt_file_read_at,
        (SELECT ref FROM scheduled_task_prompt_files pf
          WHERE pf.task_id = scheduled_tasks.task_id) AS prompt_file_ref,
        (SELECT commit_sha FROM scheduled_task_prompt_files pf
          WHERE pf.task_id = scheduled_tasks.task_id) AS prompt_file_commit,
        (SELECT label FROM scheduled_task_group g
          WHERE g.task_id = scheduled_tasks.task_id) AS group_label,
        (SELECT paused_with_group FROM scheduled_task_group g
          WHERE g.task_id = scheduled_tasks.task_id) AS paused_with_group,
        (SELECT providers_json FROM scheduled_task_delegate_providers dp
          WHERE dp.task_id = scheduled_tasks.task_id) AS delegate_providers_json,
        (SELECT max_live_runs FROM scheduled_task_live_run_limit lr
          WHERE lr.task_id = scheduled_tasks.task_id) AS max_live_runs,
        (SELECT exemption FROM scheduled_task_cap_exemption ce
          WHERE ce.task_id = scheduled_tasks.task_id) AS cap_exemption,
        (SELECT constraints_json FROM scheduled_task_routing_constraints rcon
          WHERE rcon.task_id = scheduled_tasks.task_id) AS routing_constraints_json,
        (SELECT changed_by_json FROM scheduled_task_changed_by cb
          WHERE cb.task_id = scheduled_tasks.task_id) AS changed_by_json,
        COALESCE((SELECT revision FROM scheduled_task_revision rv
          WHERE rv.task_id = scheduled_tasks.task_id), 0) AS revision
      FROM scheduled_tasks
      WHERE task_id = ${id}
    `.pipe(NodeSqliteClient.readOnly);

    const findTaskState = Effect.fn("ScheduledTaskService.findTask")(function* (
      id: ScheduledTaskId,
    ) {
      const rows = yield* getRows(id).pipe(
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );
      const row = rows[0];
      if (row === undefined) return null;
      const task = withPolicy(yield* decodeRow(row, yield* readWebhookOrigin));
      return {
        task: withRunCheck(yield* Ref.get(runChecks))(withDefaultModel(yield* readSettings)(task)),
        lastRunId: row.last_run_id ?? null,
        lastTrigger: row.last_run_trigger,
        lastDeliveryId: row.last_run_webhook_delivery_id,
        backoff: row.backoff_interval_ms,
      };
    });
    const findTask = (id: ScheduledTaskId) =>
      findTaskState(id).pipe(Effect.map((state) => state?.task ?? null));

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
    ) => {
      const keepRunTiming = sql`${keptSchedule !== null ? 1 : 0} = 1
        AND scheduled_tasks.schedule_json IN (
          excluded.schedule_json, ${keptSchedule === null ? null : JSON.stringify(keptSchedule)}
        )
        AND scheduled_tasks.enabled = excluded.enabled`;
      return sql<{ task_id: string }>`
        INSERT INTO scheduled_tasks (
          incarnation_id,
          task_id,
          title,
          description_json,
          prompt,
          enabled,
          schedule_json,
          project_id,
          thread_id,
          thread_mode,
          workspace_strategy_json,
          model_selection_json,
          fallback_model_selections_json,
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
          webhook_token,
          webhook_secret
        )
        SELECT
          lower(hex(randomblob(16))),
          ${task.id},
          ${task.title},
          ${task.description === undefined ? null : encodeDescriptionJson(task.description)},
          ${task.prompt},
          ${task.enabled ? 1 : 0},
          ${JSON.stringify(task.schedule)},
          ${task.projectId},
          ${task.threadId},
          ${scheduledTaskThreadMode(task)},
          ${JSON.stringify(task.workspaceStrategy)},
          ${JSON.stringify(task.modelSelection)},
          ${task.fallbackModelSelections === undefined ? null : encodeFallbackModelSelectionsJson(task.fallbackModelSelections)},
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
          ${webhook.token},
          ${webhook.secret}
        WHERE ${requireExisting ? 0 : 1} = 1
           OR EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${task.id})
        ON CONFLICT (task_id)
        DO UPDATE SET
          title = excluded.title,
          description_json = COALESCE(excluded.description_json, scheduled_tasks.description_json),
          prompt = excluded.prompt,
          enabled = excluded.enabled,
          schedule_json = excluded.schedule_json,
          usage_hold_json = CASE WHEN ${keptSchedule !== null ? 1 : 0} THEN scheduled_tasks.usage_hold_json
            ELSE ${
              task.schedule.type === "fixed_time" && task.nextRunAt !== null
                ? encodeUsageHold({
                    until: task.nextRunAt,
                    heldOccurrence: {
                      at: task.nextRunAt,
                      schedule: task.schedule,
                      timeZone: DateTime.zoneMakeLocal().id,
                    },
                  })
                : null
            } END,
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
          fallback_model_selections_json = COALESCE(excluded.fallback_model_selections_json, scheduled_tasks.fallback_model_selections_json),
          runtime_mode = excluded.runtime_mode,
          interaction_mode = excluded.interaction_mode,
          creation_source = excluded.creation_source,
          updated_at = excluded.updated_at,
          -- Keep a next_run_at that a finishing run moved during this save, unless
          -- another edit changed the schedule or enabled state meanwhile.
          next_run_at = CASE WHEN ${keepRunTiming}
            THEN scheduled_tasks.next_run_at ELSE excluded.next_run_at END,
          repo_retry_at = CASE WHEN ${keepRunTiming}
            THEN scheduled_tasks.repo_retry_at ELSE NULL END,
          backoff_interval_ms = CASE WHEN ${keepRunTiming}
            THEN scheduled_tasks.backoff_interval_ms ELSE NULL END,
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
    };

    const toRevision = (row: SharedRevisionRow | undefined): ScheduledTaskSharedRevision | null =>
      row === undefined
        ? null
        : { at: row.revision_at, environmentId: EnvironmentId.make(row.revision_environment_id) };

    const storedRevisions = (id: ScheduledTaskId) =>
      Effect.all({
        shared: sql<SharedRevisionRow>`
          SELECT revision_at, revision_environment_id FROM scheduled_task_shared
          WHERE task_id = ${id}`,
        deletion: sql<SharedRevisionRow>`
          SELECT revision_at, revision_environment_id FROM scheduled_task_shared_deletions
          WHERE task_id = ${id}`,
      }).pipe(
        Effect.map(({ shared, deletion }) => ({
          shared: toRevision(shared[0]),
          deletion: toRevision(deletion[0]),
        })),
      );

    // Later than anything stored, even when this machine's clock is behind, so an edit always
    // beats the version it edited.
    const revisionAfter = Effect.fnUntraced(function* (
      storedAts: ReadonlyArray<string | undefined>,
    ) {
      const nowMs = DateTime.toEpochMillis(yield* localNow);
      const after = storedAts.map((at) => (at === undefined ? 0 : Date.parse(at) + 1));
      const revision: ScheduledTaskSharedRevision = {
        at: iso(DateTime.makeUnsafe(Math.max(nowMs, ...after))),
        environmentId: hereEnvironmentId,
      };
      return revision;
    });

    const stampRevision = Effect.fn("ScheduledTaskService.stampRevision")(function* (
      id: ScheduledTaskId,
    ) {
      const stored = yield* storedRevisions(id);
      return yield* revisionAfter([stored.shared?.at, stored.deletion?.at]);
    });

    const writeSharing = (id: ScheduledTaskId, sharing: ScheduledTaskSharing) =>
      sql`
        INSERT INTO scheduled_task_shared (
          task_id, revision_at, revision_environment_id, project_json,
          excluded_environment_ids_json, run_on
        ) VALUES (
          ${id},
          ${sharing.revision.at},
          ${sharing.revision.environmentId},
          ${JSON.stringify(sharing.project)},
          ${JSON.stringify(sharing.excludedEnvironmentIds)},
          ${sharing.runOn ?? "every"}
        )
        ON CONFLICT (task_id) DO UPDATE SET
          revision_at = excluded.revision_at,
          revision_environment_id = excluded.revision_environment_id,
          project_json = excluded.project_json,
          excluded_environment_ids_json = excluded.excluded_environment_ids_json,
          run_on = excluded.run_on
      `.pipe(
        Effect.andThen(sql`DELETE FROM scheduled_task_shared_deletions WHERE task_id = ${id}`),
      );

    const writeDeletion = (id: ScheduledTaskId, revision: ScheduledTaskSharedRevision) =>
      sql`
        INSERT INTO scheduled_task_shared_deletions (task_id, revision_at, revision_environment_id)
        VALUES (${id}, ${revision.at}, ${revision.environmentId})
        ON CONFLICT (task_id) DO UPDATE SET
          revision_at = excluded.revision_at,
          revision_environment_id = excluded.revision_environment_id
      `.pipe(Effect.andThen(sql`DELETE FROM scheduled_task_shared WHERE task_id = ${id}`));

    const writeChangedBy = (id: ScheduledTaskId, changedBy: ScheduledTaskChangedBy | null) =>
      changedBy === null
        ? sql`DELETE FROM scheduled_task_changed_by WHERE task_id = ${id}`
        : sql`
            INSERT INTO scheduled_task_changed_by (task_id, changed_by_json)
            VALUES (${id}, ${encodeChangedByJson(changedBy)})
            ON CONFLICT (task_id) DO UPDATE SET changed_by_json = excluded.changed_by_json
          `;

    // Every editor-visible write bumps this in its own transaction. A counter, not a timestamp.
    // Deleting a task keeps its row, so a recreated id never reuses a revision a client holds.
    const bumpRevision = (id: ScheduledTaskId) =>
      sql<{ readonly revision: number }>`
        INSERT INTO scheduled_task_revision (task_id, revision) VALUES (${id}, 1)
        ON CONFLICT (task_id) DO UPDATE SET revision = revision + 1
        RETURNING revision
      `.pipe(Effect.map(([row]) => row?.revision ?? 0));

    const storedRevision = Effect.fn("ScheduledTaskService.storedRevision")(function* (
      id: ScheduledTaskId,
    ) {
      const [stored] = yield* sql<{ readonly revision: number | null }>`
        SELECT COALESCE(rv.revision, 0) AS revision
        FROM scheduled_tasks t
        LEFT JOIN scheduled_task_revision rv ON rv.task_id = t.task_id
        WHERE t.task_id = ${id}`;
      return stored?.revision ?? null;
    });

    // For an edit that is not a save: records who made it, and stamps a shared task with a new
    // revision so other machines take the change and its author together.
    const recordChange = Effect.fn("ScheduledTaskService.recordChange")(function* (
      id: ScheduledTaskId,
      by: ScheduledTaskChanger,
    ) {
      const changedBy: ScheduledTaskChangedBy = { ...by, at: iso(yield* localNow) };
      yield* writeChangedBy(id, changedBy);
      const configRevision = yield* bumpRevision(id);
      if ((yield* storedRevisions(id)).shared !== null) {
        const revision = yield* stampRevision(id);
        yield* sql`
          UPDATE scheduled_task_shared
          SET revision_at = ${revision.at}, revision_environment_id = ${revision.environmentId}
          WHERE task_id = ${id}
        `;
      }
      return { changedBy, revision: configRevision };
    });

    const stampOrderRevision = Effect.fn("ScheduledTaskService.stampOrderRevision")(function* (
      projectKey: string,
    ) {
      const [stored] = yield* sql<SharedRevisionRow>`
        SELECT revision_at, revision_environment_id FROM scheduled_task_project_machine_orders
        WHERE project_key = ${projectKey}`;
      return yield* revisionAfter([stored?.revision_at]);
    });

    const writeMachineOrder = (order: ScheduledTaskProjectMachineOrder) =>
      sql`
        INSERT INTO scheduled_task_project_machine_orders (
          project_key, project_json, order_json, witness_environment_id,
          revision_at, revision_environment_id
        ) VALUES (
          ${scheduledTaskSharedProjectKey(order.project)},
          ${JSON.stringify(order.project)},
          ${JSON.stringify([...new Set(order.order)])},
          ${scheduledTaskMachineOrderWitness(order)},
          ${order.revision.at},
          ${order.revision.environmentId}
        )
        ON CONFLICT (project_key) DO UPDATE SET
          order_json = excluded.order_json,
          witness_environment_id = excluded.witness_environment_id,
          revision_at = excluded.revision_at,
          revision_environment_id = excluded.revision_environment_id
      `;

    const readMachineOrder = Effect.fn("ScheduledTaskService.readMachineOrder")(function* (
      projectKey: string,
    ) {
      const [row] = yield* sql<MachineOrderRow>`
        SELECT project_json, order_json, witness_environment_id, revision_at, revision_environment_id
        FROM scheduled_task_project_machine_orders WHERE project_key = ${projectKey}`;
      return row === undefined ? undefined : yield* decodeMachineOrderRow(machineOrderFields(row));
    });

    // The newer order first (the held one on a tie), then the machines only the others rank. Its
    // witness was confirmed for its own machines only.
    const combineMachineOrders = (
      orders: ReadonlyArray<ScheduledTaskProjectMachineOrder | undefined>,
    ) => {
      const [first, ...rest] = orders
        .filter((order) => order !== undefined)
        .toSorted((a, b) => compareScheduledTaskSharedRevisions(b.revision, a.revision));
      return {
        order: [...new Set([...(first?.order ?? []), ...rest.flatMap((order) => order.order)])],
        witness: scheduledTaskMachineOrderWitness(first),
        witnessed: first?.order ?? [],
      };
    };

    // The machines other than this one that must confirm the witness before an order carries it:
    // all of them for a new witness, else those not under it in the stored order.
    const machinesToConfirm = (
      order: ReadonlyArray<EnvironmentId>,
      witness: EnvironmentId | null,
      stored: {
        readonly witness: EnvironmentId | null;
        readonly witnessed: ReadonlyArray<EnvironmentId>;
      },
    ) =>
      witness === null
        ? []
        : order.filter(
            (id) =>
              id !== hereEnvironmentId &&
              (witness !== stored.witness || !stored.witnessed.includes(id)),
          );

    // A share whose project key changes takes its machine order along. A key that has an order
    // already keeps the newer of the two first, then the machines only the other one ranks.
    const carryMachineOrder = Effect.fn("ScheduledTaskService.carryMachineOrder")(function* (
      from: ScheduledTaskSharing["project"],
      to: ScheduledTaskSharing["project"],
    ) {
      const toKey = scheduledTaskSharedProjectKey(to);
      if (scheduledTaskSharedProjectKey(from) === toKey) return;
      const carried = yield* readMachineOrder(scheduledTaskSharedProjectKey(from));
      if (carried === undefined) return;
      const held = yield* readMachineOrder(toKey);
      const combined = combineMachineOrders([held, carried]);
      const { order } = combined;
      // Nothing confirmed the witness to the machines only the older order ranks.
      const witness =
        machinesToConfirm(order, combined.witness, combined).length > 0 ? null : combined.witness;
      if (
        held !== undefined &&
        order.every((id, index) => held.order[index] === id) &&
        witness === scheduledTaskMachineOrderWitness(held)
      ) {
        return;
      }
      yield* writeMachineOrder({
        project: to,
        order,
        witnessEnvironmentId: witness,
        revision: yield* stampOrderRevision(toKey),
      });
    });

    // Shares this machine keyed by a fork's upstream move once to its origin, with a new revision.
    // Not those another machine wrote: there the key can be a clone of that upstream with no other
    // remote. Not later ones either: a received origin reads as the upstream of a fork of that fork.
    const moveSharesToOriginKeys = Effect.gen(function* () {
      const [done] = yield* sql`
        SELECT name FROM scheduled_task_upgrades WHERE name = ${ORIGIN_KEYED_SHARES_UPGRADE}`;
      if (done !== undefined) return;
      const shares = yield* sql<{ readonly task_id: string }>`
        SELECT task_id FROM scheduled_task_shared`;
      for (const share of shares) {
        const id = ScheduledTaskId.make(share.task_id);
        const task = yield* findTask(id);
        const from = task?.shared?.project;
        if (
          task == null ||
          task.shared == null ||
          task.shared.revision.environmentId !== hereEnvironmentId ||
          from?.type !== "repository"
        ) {
          continue;
        }
        const project = Option.getOrUndefined(yield* projects.getById(task.projectId));
        const identity =
          project === undefined ? null : yield* repositoryIdentities.resolve(project.workspaceRoot);
        const upstream = identity?.canonicalKey;
        const origin = identity === null ? undefined : repositoryGroupingKeyOf(identity);
        // oxlint-disable-next-line t3code/no-canonical-key-comparison -- the key that moves is the upstream itself
        if (from.canonicalKey !== upstream || origin === undefined || origin === upstream) continue;
        const to = { ...from, canonicalKey: origin };
        const shared = task.shared;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* writeSharing(id, { ...shared, project: to, revision: yield* stampRevision(id) });
            yield* carryMachineOrder(from, to);
          }),
        );
      }
      yield* sql`INSERT INTO scheduled_task_upgrades (name) VALUES (${ORIGIN_KEYED_SHARES_UPGRADE})`;
    }).pipe(
      Effect.withSpan("ScheduledTaskService.moveSharesToOriginKeys"),
      // Not done is tried again at the next start.
      Effect.catchCause((cause) =>
        Effect.logError("Could not move shared tasks to their origin keys", { cause }),
      ),
    );
    yield* moveSharesToOriginKeys;

    const readFleetHeldSince = sql<{ readonly held_at: string | null }>`
      SELECT MIN(held_at) AS held_at FROM scheduled_task_fleet_holds`.pipe(
      Effect.map(([row]) => row?.held_at ?? null),
    );

    // Why a task may not be turned on. A one-time task is refused once its time passed before `now`.
    const enableRefusal = (task: ScheduledTask, now: DateTime.DateTime): string | undefined => {
      if (task.schedule.type === "webhook" && webhookPolicyBlock !== undefined) {
        return webhookPolicyBlock;
      }
      const modeDenial =
        task.threadId === null
          ? managedRuntimeModeDenial(managedPolicy.summary, task.runtimeMode)
          : undefined;
      return modeDenial ?? passedOnceMessage({ enabled: true, schedule: task.schedule }, now);
    };

    // Older releases held a fleet pause by turning tasks off and marking them. Once nothing holds
    // this machine, turn back on each marked task nobody has changed since, scheduled from when the
    // pause began. Sooner, a shared task's new revision would start it on older machines still held.
    const restoreFleetPausedTasks = Effect.gen(function* () {
      const [marksTable] = yield* sql`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'scheduled_task_fleet_marks'`;
      if (marksTable === undefined) return;
      const marks = yield* sql<{ readonly task_id: string; readonly paused_at: string }>`
        SELECT task_id, MIN(paused_updated_at) AS paused_at FROM scheduled_task_fleet_marks
        GROUP BY task_id`;
      const restore: Array<{ readonly task: ScheduledTask; readonly pausedAt: DateTime.Utc }> = [];
      for (const mark of marks) {
        const task = yield* findTask(ScheduledTaskId.make(mark.task_id));
        const changedBy = task?.changedBy;
        if (
          task == null ||
          task.enabled ||
          changedBy?.kind !== FLEET_PAUSE_CHANGER.kind ||
          changedBy.client !== FLEET_PAUSE_CHANGER.client
        ) {
          continue;
        }
        const pausedAt = DateTime.make(mark.paused_at);
        // Judged as at the pause start, so a one-time task that came due during the pause runs.
        if (Option.isNone(pausedAt) || enableRefusal(task, pausedAt.value) !== undefined) continue;
        restore.push({ task, pausedAt: pausedAt.value });
      }
      const now = yield* localNow;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (const { task, pausedAt } of restore) {
            const restored = yield* sql`
              UPDATE scheduled_tasks
              SET enabled = 1, next_run_at = ${nextRunAt({ ...task, enabled: true }, pausedAt)},
                  updated_at = ${iso(now)}
              WHERE task_id = ${task.id} AND enabled = 0 AND updated_at = ${task.updatedAt}
              RETURNING task_id`;
            // A new shared revision carries the task back on to the machines the pause exempted.
            if (restored.length > 0) yield* recordChange(task.id, FLEET_PAUSE_CHANGER);
          }
          yield* sql`DROP TABLE scheduled_task_fleet_marks`;
        }),
      );
    }).pipe(
      Effect.withSpan("ScheduledTaskService.restoreFleetPausedTasks"),
      // Not done is tried again at the next start or release; it never keeps a release from
      // letting the machine go.
      Effect.catchCause((cause) =>
        Effect.logError("Could not restore the tasks an earlier fleet pause turned off", {
          cause,
        }),
      ),
    );
    const heldAtStart = yield* readFleetHeldSince;
    if (heldAtStart === null) yield* restoreFleetPausedTasks;
    yield* Ref.set(fleetHeldSince, heldAtStart);

    const deleteLocalRows = (id: ScheduledTaskId) =>
      sql`DELETE FROM scheduled_task_webhook_deliveries WHERE task_id = ${id}`.pipe(
        Effect.andThen(sql`DELETE FROM scheduled_task_sidebar WHERE task_id = ${id}`),
        Effect.andThen(sql`DELETE FROM scheduled_task_default_model WHERE task_id = ${id}`),
        Effect.andThen(sql`DELETE FROM scheduled_task_shared WHERE task_id = ${id}`),
        Effect.andThen(sql`DELETE FROM scheduled_task_one_machine_decision WHERE task_id = ${id}`),
        Effect.andThen(sql`DELETE FROM scheduled_task_occurrence_claims WHERE task_id = ${id}`),
        Effect.andThen(sql`DELETE FROM scheduled_task_catch_up WHERE task_id = ${id}`),
        Effect.andThen(sql`DELETE FROM scheduled_task_drain_holds WHERE task_id = ${id}`),
        Effect.andThen(sql`DELETE FROM scheduled_task_run_conditions WHERE task_id = ${id}`),
        Effect.andThen(sql`DELETE FROM scheduled_task_prompt_files WHERE task_id = ${id}`),
        Effect.andThen(sql`DELETE FROM scheduled_task_group WHERE task_id = ${id}`),
        Effect.andThen(sql`DELETE FROM scheduled_task_delegate_providers WHERE task_id = ${id}`),
        Effect.andThen(sql`DELETE FROM scheduled_task_live_run_limit WHERE task_id = ${id}`),
        Effect.andThen(sql`DELETE FROM scheduled_task_cap_exemption WHERE task_id = ${id}`),
        Effect.andThen(sql`DELETE FROM scheduled_task_routing_constraints WHERE task_id = ${id}`),
        Effect.andThen(sql`DELETE FROM scheduled_task_changed_by WHERE task_id = ${id}`),
        Effect.andThen(sql`DELETE FROM scheduled_task_runs WHERE task_id = ${id}`),
        Effect.andThen(sql`DELETE FROM scheduled_tasks WHERE task_id = ${id}`),
      );

    // With `expectedRevision`, a task changed since the caller read it is kept: the caller chose
    // to delete the version it saw.
    const deleteRow = (id: ScheduledTaskId, expectedRevision?: number) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            if (expectedRevision !== undefined) {
              // A task already gone is deleted as far as the caller is concerned.
              const stored = yield* storedRevision(id);
              if (stored !== null && stored !== expectedRevision)
                return yield* revisionConflict(id);
            }
            if ((yield* storedRevisions(id)).shared !== null) {
              yield* writeDeletion(id, yield* stampRevision(id));
            }
            yield* deleteLocalRows(id);
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not delete schedule task.", { taskId: id, cause }),
          ),
        );

    const markRunning = (input: {
      readonly id: ScheduledTaskId;
      readonly startedAtIso: string;
      readonly trigger: ScheduledTaskRunTrigger;
      readonly scheduledFor: string | null;
      readonly webhookDeliveryId: string | null;
      /** The run the task is then on: a report from its chat and restart recovery find it by id. */
      readonly runId: string;
    }) =>
      sql<{ incarnation: string }>`
        UPDATE scheduled_tasks
        SET updated_at = ${input.startedAtIso},
            last_run_at = ${input.startedAtIso},
            backoff_interval_ms = CASE
              WHEN ${input.trigger} IN ('scheduled', 'catch_up')
                AND backoff_interval_ms IS NOT NULL AND EXISTS (
                  SELECT 1 FROM scheduled_task_runs
                  WHERE run_id = scheduled_tasks.last_run_id
                    AND outcome = 'succeeded' AND reported_outcome = 'no_work'
                )
              THEN backoff_interval_ms
              ELSE NULL
            END,
            last_run_id = ${input.runId},
            last_run_trigger = ${input.trigger},
            last_run_scheduled_for = ${input.scheduledFor},
            last_run_webhook_delivery_id = ${input.webhookDeliveryId},
            last_run_status = 'running',
            last_run_error = NULL
        WHERE task_id = ${input.id}
        RETURNING COALESCE(incarnation_id, created_at) AS incarnation
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not mark schedule task as running.", { taskId: input.id, cause }),
        ),
        Effect.flatMap((rows) =>
          rows[0] !== undefined
            ? Effect.succeed(rows[0].incarnation)
            : taskError("Schedule task not found.", { taskId: input.id }),
        ),
      );

    const markCompleted = (input: {
      readonly id: ScheduledTaskId;
      readonly completedAtIso: string;
      readonly nextRunAtIso: string | null;
      readonly status: "succeeded" | "failed";
      readonly error: string | null;
      readonly startedAtIso: string;
    }) =>
      sql`
        UPDATE scheduled_tasks
        SET updated_at = ${input.completedAtIso},
            next_run_at = ${input.nextRunAtIso},
            last_run_status = ${input.status},
            last_run_error = ${input.error},
            run_count = run_count + 1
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

    // Guarded like markCompleted, so a run cannot stamp a task recreated under its id.
    // Bookkeeping: failing it must not fail a run that already dispatched.
    const recordRunThread = (id: ScheduledTaskId, threadId: ThreadId, startedAtIso: string) =>
      sql`
        INSERT INTO scheduled_task_sidebar (task_id, last_run_thread_id)
        SELECT ${id}, ${threadId}
        WHERE EXISTS (
          SELECT 1 FROM scheduled_tasks
          WHERE task_id = ${id} AND last_run_status = 'running' AND last_run_at = ${startedAtIso}
        )
        ON CONFLICT (task_id) DO UPDATE SET last_run_thread_id = excluded.last_run_thread_id
      `.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not record schedule task run thread", { taskId: id, cause }),
        ),
      );

    // Run history is bookkeeping: failing to write it must not fail or block a run.
    const keepRunHistory = <E>(write: Effect.Effect<unknown, E>, taskId: ScheduledTaskId) =>
      write.pipe(
        Effect.asVoid,
        Effect.catch((cause) =>
          Effect.logWarning("Could not record schedule task run history", { taskId, cause }),
        ),
      );

    // Only for a task that still exists, so a run finishing after a delete leaves no orphan.
    const writeRunRecord = (record: {
      readonly promptMessageId?: string;
      readonly id: string;
      readonly taskId: ScheduledTaskId;
      readonly trigger: ScheduledTaskRunTrigger;
      readonly scheduledFor: string | null;
      readonly startedAt: string;
      readonly completedAt: string | null;
      readonly outcome: "running" | "skipped";
      readonly error?: string;
      readonly skipReason?: ScheduledTaskRunSkipReason | "previous occurrence still queued";
      readonly ranOn?: EnvironmentId;
      readonly failover: ScheduledTaskRunFailover | null;
      readonly check?: ScheduledTaskRunCheck | undefined;
      readonly usageLimit?: ScheduledTaskRunUsageLimit | undefined;
      readonly memory?: MemoryShortage | undefined;
      readonly unresolvedFallbacks?: ReadonlyArray<ScheduledTaskRunUnresolvedFallback> | undefined;
    }) =>
      sql`
        INSERT INTO scheduled_task_runs (
          run_id, task_id, trigger, scheduled_for, started_at, completed_at, outcome,
          error, skip_reason, ran_on, failover_from, failover_to, failover_reason, failover_mcp_servers_json,
          check_json, usage_limit_json, memory_json, unresolved_fallbacks_json, prompt_message_id
        )
        SELECT ${record.id}, ${record.taskId}, ${record.trigger}, ${record.scheduledFor},
          ${record.startedAt}, ${record.completedAt}, ${record.outcome},
          ${record.error ?? null}, ${record.skipReason ?? null}, ${record.ranOn ?? null},
          ${record.failover?.from ?? null}, ${record.failover?.to ?? null},
          ${record.failover?.reason ?? null},
          ${record.failover?.mcpServers === undefined ? null : encodeMcpServersJson(record.failover.mcpServers)},
          ${record.check === undefined ? null : JSON.stringify(record.check)},
          ${record.usageLimit === undefined ? null : encodeRunUsageLimitJson(record.usageLimit)},
          ${record.memory === undefined ? null : encodeRunMemoryJson(record.memory)},
          ${record.unresolvedFallbacks?.length ? encodeRunUnresolvedFallbacksJson(record.unresolvedFallbacks) : null},
          ${record.promptMessageId ?? null}
        WHERE EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${record.taskId})
        -- A retry reopens only an attempt that kept no chat. A failed run keeps its chat only once its
        -- prompt arrived (its chat reported it incomplete, or it stalled), and that result stays.
        ON CONFLICT (run_id) DO UPDATE SET
          outcome = 'running', started_at = excluded.started_at, completed_at = NULL, prompt_message_id = excluded.prompt_message_id,
          error = NULL, chat_folder = NULL, check_json = excluded.check_json,
          unresolved_fallbacks_json = excluded.unresolved_fallbacks_json
        WHERE scheduled_task_runs.outcome = 'failed' AND scheduled_task_runs.thread_id IS NULL
          AND excluded.outcome = 'running'
      `.pipe(
        Effect.andThen(sql`
          DELETE FROM scheduled_task_runs WHERE run_id IN (
            SELECT run_id FROM (
              SELECT run_id, outcome, started_at,
                skip_reason IN ${sql.in(QUIET_SKIP_REASONS)} AS quiet,
                ROW_NUMBER() OVER (
                  PARTITION BY CASE WHEN skip_reason IN ${sql.in(QUIET_SKIP_REASONS)}
                    THEN skip_reason ELSE '' END
                  ORDER BY started_at DESC, run_id DESC
                ) AS position
              FROM scheduled_task_runs WHERE task_id = ${record.taskId}
            )
            WHERE CASE WHEN quiet = 1
              THEN position > ${QUIET_SKIP_RETENTION}
              ELSE position > ${RUN_HISTORY_RETENTION}
                AND (outcome = 'skipped' OR started_at < ${runHistoryCutoff(record.startedAt)})
            END
          )
          -- The failing-check mark reads these; pruning one would bring back older answers.
          AND run_id NOT IN (SELECT run_id FROM (${latestLocalChecks(record.taskId)}))
          AND run_id NOT IN (${firstMemoryRefusalSinceStart(record.taskId)})
        `),
        // Every task's, so a task that stopped running does not keep its counts.
        Effect.andThen(sql`
          DELETE FROM scheduled_task_daily_counts
          WHERE day < ${utcDay(runHistoryCutoff(record.startedAt))}
        `),
      );
    const insertRunRecord = (record: Parameters<typeof writeRunRecord>[0]) =>
      keepRunHistory(writeRunRecord(record), record.taskId);

    const finishRunRecord = (
      taskId: ScheduledTaskId,
      id: string,
      result: {
        readonly completedAt: string;
        readonly outcome: "succeeded" | "failed" | "skipped";
        readonly threadId: ThreadId | null;
        readonly error: string | null;
        readonly failover?: ScheduledTaskRunFailover | null;
        readonly unresolvedFallbacks?:
          | ReadonlyArray<ScheduledTaskRunUnresolvedFallback>
          | undefined;
      },
    ) =>
      keepRunHistory(
        sql`
          UPDATE scheduled_task_runs
          SET completed_at = ${result.completedAt},
              outcome = ${result.outcome},
              skip_reason = ${result.outcome === "skipped" ? "auto_route_unavailable" : null},
              thread_id = ${result.threadId},
              error = ${result.error},
              failover_from = ${result.failover?.from ?? null},
              failover_to = ${result.failover?.to ?? null},
              failover_reason = ${result.failover?.reason ?? null},
              failover_mcp_servers_json = ${result.failover?.mcpServers === undefined ? null : encodeMcpServersJson(result.failover.mcpServers)},
              unresolved_fallbacks_json = ${result.unresolvedFallbacks?.length ? encodeRunUnresolvedFallbacksJson(result.unresolvedFallbacks) : null}
          WHERE run_id = ${id} AND outcome = 'running'
        `,
        taskId,
      );

    // The result of a run whose prompt reached its chat, a reported `incomplete` included. A run
    // without a chat is one the next attempt reopens, so its result is not kept.
    // Run history is bookkeeping: when it cannot be read, the attempt's own result stands.
    const settledRunResult = (taskId: ScheduledTaskId, id: string) =>
      sql<{ readonly outcome: "succeeded" | "failed"; readonly error: string | null }>`
        SELECT outcome, error FROM scheduled_task_runs
        WHERE run_id = ${id} AND outcome IN ('succeeded', 'failed') AND thread_id IS NOT NULL
      `.pipe(
        Effect.map(([run]) => run ?? null),
        Effect.catch((cause) =>
          Effect.logWarning("Could not read schedule task run history", { taskId, cause }).pipe(
            Effect.as(null),
          ),
        ),
      );

    // Before the launch, so startup still finds the chat when a restart cuts the run after it.
    const nameRunChat = (taskId: ScheduledTaskId, id: string, threadId: ThreadId) =>
      keepRunHistory(
        sql`
          UPDATE scheduled_task_runs SET thread_id = ${threadId}
          WHERE run_id = ${id} AND outcome = 'running'
        `,
        taskId,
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

    const unresolvedFallbacksFor = (task: ScheduledTask) =>
      Option.isNone(accountRouting) ||
      !accountRouting.value.unresolvedFallbacks ||
      !task.fallbackModelSelections?.length
        ? Effect.succeed([] as ReadonlyArray<ScheduledTaskRunUnresolvedFallback>)
        : accountRouting.value.unresolvedFallbacks({
            projectId: task.projectId,
            fallbackModelSelections: task.fallbackModelSelections,
            scheduled: true,
          });

    const isAutoThread = (thread: OrchestrationV2ThreadShell) =>
      thread.modelSelection?.quotaAwareAuto === true || thread.autoRouteOwnerRunId !== undefined;
    const continuationRouting = (thread: OrchestrationV2ThreadShell, task: ScheduledTask) =>
      thread.modelSelection !== undefined &&
      !isAutoThread(thread) &&
      (thread.activeProviderThreadId !== null ||
        thread.latestRunId !== null ||
        thread.delegatedFrom !== undefined)
        ? {
            currentInstanceId:
              thread.activeProviderThreadId === null ? null : thread.providerInstanceId,
            runtimeMode: thread.runtimeMode,
            ...(task.fallbackModelSelections === undefined
              ? {}
              : { fallbackModelSelections: task.fallbackModelSelections }),
          }
        : undefined;

    const readBoundThread = (threadId: ThreadId) =>
      threadManagement.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));

    const boundFailover = Effect.fn("ScheduledTaskService.boundFailover")(function* (
      task: ScheduledTask,
      threadId: ThreadId,
    ) {
      if (Option.isNone(accountRouting)) return undefined;
      const thread = yield* readBoundThread(threadId);
      if (thread === null) return undefined;
      const continuation = continuationRouting(thread, task);
      if (continuation === undefined) return undefined;
      const selection = yield* accountRouting.value.route({
        selection: thread.modelSelection,
        projectId: thread.projectId,
        requesterThreadId: thread.id,
        currentInstanceId: continuation.currentInstanceId,
        scheduled: true,
        scheduledContinuation: continuation,
      });
      return selection === thread.modelSelection ? undefined : selection;
    });

    // Settings decide the launch model, and a limited account can hand the launch to another.
    const launchSelectionFor = Effect.fn("ScheduledTaskService.launchSelectionFor")(function* (
      task: ScheduledTask,
    ) {
      const own: ModelSelection = launchModelSelection(yield* readSettings, task);
      const route: AccountRouting.LaunchRoute = Option.isNone(accountRouting)
        ? { selection: own, failover: null }
        : yield* accountRouting.value.failoverLaunch({
            selection: own,
            projectId: task.projectId,
            scheduled: true,
            ...(task.fallbackModelSelections === undefined
              ? {}
              : { fallbackModelSelections: task.fallbackModelSelections }),
          });
      const unresolvedFallbacks = yield* unresolvedFallbacksFor(task);
      if (unresolvedFallbacks.length > 0) {
        yield* Effect.logWarning(
          "Scheduled task has saved fallbacks that resolved to no eligible account",
          {
            taskId: task.id,
            unresolvedFallbacks,
          },
        );
      }
      return {
        selection: route.selection,
        crossProviderFailoverFrom:
          route.failover?.reason === "usageLimit" ? route.failover.crossProviderFrom : undefined,
        failover:
          route.failover === null
            ? null
            : {
                from:
                  route.failover.reason === "usageLimit"
                    ? (route.failover.crossProviderFrom ?? own.instanceId)
                    : own.instanceId,
                to: route.selection.instanceId,
                ...route.failover,
              },
        unresolvedFallbacks,
      };
    });

    const readPromptFile = Effect.fn("ScheduledTaskService.readPromptFile")(function* (
      projectId: ProjectId,
      path: string,
    ) {
      const unreadable = (detail: string) =>
        new PromptFileReader.PromptFileReadError({
          path,
          ref: null,
          detail,
          lostConnection: false,
        });
      const project = yield* projects
        .getById(projectId)
        .pipe(
          Effect.mapError((error) =>
            unreadable(`could not look up the task's project: ${error.message}`),
          ),
        );
      if (Option.isNone(project)) {
        return yield* unreadable("the task's project is not on this machine.");
      }
      return yield* promptFiles.read({ cwd: project.value.workspaceRoot, path });
    });

    // The stored text shows what the last run read. Only the task, project and file this read was
    // for keep it, and a read that started before the stored one never replaces it.
    const readRunPromptFile = Effect.fn("ScheduledTaskService.readRunPromptFile")(function* (
      task: ScheduledTask,
      path: string,
    ) {
      const readAt = iso(yield* localNow);
      const read = yield* readPromptFile(task.projectId, path);
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const recorded = yield* sql`
              UPDATE scheduled_task_prompt_files
              SET read_at = ${readAt}, ref = ${read.ref}, commit_sha = ${read.commit}
              WHERE task_id = ${task.id} AND path = ${path}
                AND (read_at IS NULL OR read_at <= ${readAt})
                AND EXISTS (
                  SELECT 1 FROM scheduled_tasks
                  WHERE task_id = ${task.id} AND created_at = ${task.createdAt}
                    AND project_id = ${task.projectId}
                )
              RETURNING task_id
            `;
            if (recorded.length > 0) {
              yield* sql`UPDATE scheduled_tasks SET prompt = ${read.text} WHERE task_id = ${task.id}`;
            }
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not record the prompt file's text.", { taskId: task.id, cause }),
          ),
        );
      return read;
    });

    // A scheduled run can start on a wake, before the network is back. It runs in the background
    // and holds the task's reservation, so its wait holds up no other task and cannot run it twice.
    const readScheduledPromptFile = (task: ScheduledTask, path: string) =>
      NetworkRecoveryWorker.retryAfterLostConnection(
        Effect.gen(function* () {
          const current = yield* findTask(task.id);
          if (current === null || !current.enabled || current.createdAt !== task.createdAt) {
            return yield* taskError(
              "The task was paused or deleted while its run waited for the network.",
              { taskId: task.id },
            );
          }
          return yield* readRunPromptFile(task, path).pipe(
            Effect.tapError((error) =>
              isLostPromptFileRead(error)
                ? Effect.logWarning("Scheduled task prompt file read lost its connection", {
                    taskId: task.id,
                    detail: error.detail,
                  })
                : Effect.void,
            ),
          );
        }),
        {
          isLostConnection: isLostPromptFileRead,
          giveUp: (error, why) =>
            new PromptFileReader.PromptFileReadError({
              path: error.path,
              ref: error.ref,
              detail: `${error.detail} ${why}`,
              lostConnection: true,
            }),
        },
      );
    // Reads every run row but only the queued runs' messages, so the cost per
    // due interval tracks the thread's run count, not its transcript.
    const queuedOccurrence = Effect.fn("ScheduledTaskService.queuedOccurrence")(function* (
      taskId: ScheduledTaskId,
      threadId: ThreadId,
      currentDemandId: string | null = null,
    ) {
      const { runs } = yield* threadManagement.getThreadRecords(threadId, ["runs"]);
      const queued = runs.filter(
        (run) =>
          run.status === "queued" && (currentDemandId === null || run.demandId !== currentDemandId),
      );
      if (queued.length === 0) return null;
      const queuedMessageIds = new Set(queued.map((run) => run.userMessageId));
      const { messages } = yield* threadManagement.getThreadRecords(threadId, ["messages"], {
        messageIds: [...queuedMessageIds],
      });
      const incarnationRuns = yield* sql<{ run_id: string }>`
        SELECT run_id FROM scheduled_task_runs WHERE task_id = ${taskId}
      `.pipe(NodeSqliteClient.readOnly);
      const incarnationMessageIds = new Set<string>(
        incarnationRuns.map((row) => promptMessageId(launchKey(row.run_id))),
      );
      const taskMessageIds = new Set(
        messages
          .filter(
            (message) =>
              message.scheduledTaskId === taskId &&
              (!message.id.startsWith("scheduled-task-message:") ||
                message.id.includes(":webhook:") ||
                incarnationMessageIds.has(message.id)),
          )
          .map((message) => message.id),
      );
      const occurrences = queued.filter((run) => taskMessageIds.has(run.userMessageId));
      return occurrences.some((run) => run.queueHeld === true)
        ? "held"
        : occurrences.length > 0
          ? "queued"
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

    const clearIntervalBackoff = (id: ScheduledTaskId) => sql`
      UPDATE scheduled_tasks
      SET next_run_at = CASE WHEN next_run_at = (
            SELECT strftime('%Y-%m-%dT%H:%M:%fZ',
              unixepoch(completed_at, 'subsec') + backoff_interval_ms / 1000.0, 'unixepoch')
            FROM scheduled_task_runs WHERE run_id = scheduled_tasks.last_run_id
          ) THEN (
            SELECT strftime('%Y-%m-%dT%H:%M:%fZ', unixepoch(completed_at, 'subsec') +
              max(json_extract(schedule_json, '$.everyMs'), ${MIN_SCHEDULED_TASK_INTERVAL_MS}) / 1000.0,
              'unixepoch')
            FROM scheduled_task_runs WHERE run_id = scheduled_tasks.last_run_id
          ) ELSE next_run_at END,
          backoff_interval_ms = NULL
      WHERE task_id = ${id} AND backoff_interval_ms IS NOT NULL
    `;

    // A dispatch is recorded once the message is accepted; the provider can still
    // reject the turn after that, so follow the run and record its failure. A one-time
    // task whose turn completed at or after its runAt is spent, so it is removed; its
    // thread stays. A paused task always has a NULL next_run_at, so that alone proves nothing.
    const recordRunOutcome = Effect.fn("ScheduledTaskService.recordRunOutcome")(function* (
      taskId: ScheduledTaskId,
      startedAtIso: string,
      threadId: ThreadId,
      messageId: MessageId,
    ) {
      const shell = yield* threadManagement.getThreadShell(threadId);
      if (shell === null) return;
      const thread = { projectId: shell.projectId, threadId };
      const { runs } = yield* threadManagement.getProjectThreadRecords(thread, ["runs"]);
      const dispatched = runs.find((run) => run.userMessageId === messageId);
      if (dispatched === undefined) return;
      const settlement = yield* threadManagement.waitForThread({
        ...thread,
        runId: dispatched.id,
        untilDelegatedWorkSettled: true,
        timeoutMs: RUN_OUTCOME_WAIT_MS,
      });
      const { run } = settlement;
      if (run === null || !isOrchestrationV2TerminalRunStatus(run.status)) return;
      if (run.status === "completed") {
        yield* recordScheduledReceipt(
          sql,
          messageId,
          threadId,
          iso(yield* localNow),
          settlement,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not verify the scheduled run receipt", { taskId, cause }),
          ),
        );
        const removed = yield* sql`
          DELETE FROM scheduled_tasks
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND last_run_status = 'succeeded' AND next_run_at IS NULL
            AND json_extract(schedule_json, '$.type') = 'once'
            AND julianday(last_run_at) >= julianday(json_extract(schedule_json, '$.runAt'))
          RETURNING task_id
        `;
        if (removed.length > 0) yield* notifyChanged;
        return;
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
      if (
        run.status === "cancelled" &&
        messages.find((message) => message.id === messageId)?.runId !== run.id
      )
        return;
      const error =
        latestRootProviderFailure(run, turnItems)?.message ?? UNSUCCESSFUL_RUN_ERRORS[run.status];
      const updated = yield* sql.withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql`
            UPDATE scheduled_tasks
            SET last_run_status = 'failed', last_run_error = ${error}
            WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
              AND (last_run_status = 'succeeded'
                OR (last_run_status = 'failed' AND last_run_error = ${HELD_OCCURRENCE_ERROR}))
            RETURNING task_id
          `;
          if (rows.length === 0) return false;
          yield* clearIntervalBackoff(taskId);
          return true;
        }),
      );
      if (updated) yield* notifyChanged;
    });

    const holdForUpdate = Effect.fn("ScheduledTaskService.holdForUpdate")(function* (
      tasks: ReadonlyArray<ScheduledTask>,
      now: DateTime.DateTime,
      admitted = false,
    ) {
      yield* Effect.forEach(
        tasks,
        (task) => {
          if (task.schedule.type !== "fixed_time" || task.nextRunAt === null) return Effect.void;
          // A one-machine turn can leave next_run_at short of the next time, which then comes due.
          const latest = latestMissedFixedTimeRun(task.schedule, now)?.at;
          const heldAt = DateTime.makeUnsafe(
            Math.max(
              Date.parse(task.nextRunAt),
              latest === undefined ? -Infinity : DateTime.toEpochMillis(latest),
            ),
          );
          if (!admitted && isMissedFixedTimeRun(task.schedule, heldAt, now)) return Effect.void;
          return sql`
            INSERT INTO scheduled_task_drain_holds (task_id, held_at, next_run_at)
            VALUES (${task.id}, ${iso(heldAt)}, ${task.nextRunAt})
            ON CONFLICT (task_id) DO UPDATE SET
              held_at = excluded.held_at,
              next_run_at = excluded.next_run_at
            WHERE held_at <> excluded.held_at OR next_run_at <> excluded.next_run_at
          `.pipe(
            Effect.mapError((cause) =>
              taskError("Could not hold the schedule task run for an update.", {
                taskId: task.id,
                cause,
              }),
            ),
          );
        },
        { discard: true },
      );
    });

    const runTask = Effect.fn("ScheduledTaskService.runTask")(function* (
      task: ScheduledTask,
      trigger: "scheduled" | "manual" | "webhook",
      webhook?: {
        readonly deliveryId: string;
        readonly prompt: string;
        readonly dispatched: Ref.Ref<boolean>;
      },
      fire?: ScheduledFire,
    ) {
      // Read before reserving: nothing between the reservation and its release may fail.
      const startedAt = yield* localNow;
      const startedAtIso = iso(startedAt);
      const recordTrigger: ScheduledTaskRunTrigger =
        trigger === "scheduled" && fire?.catchUp === true ? "catch_up" : trigger;
      let runRecordId = `${task.id}:${DateTime.toEpochMillis(startedAt)}:${recordTrigger}`;
      const run = Effect.gen(function* () {
        // Re-read stale poll snapshots so deleted, paused or postponed tasks cannot fire.
        const previous = yield* findTaskState(task.id);
        if (previous === null) {
          if (webhook !== undefined) {
            return yield* new WebhookDeliverySkipped({
              reason: "The task was deleted before this delivery ran.",
            });
          }
          if (trigger !== "scheduled") {
            return yield* taskError("Schedule task not found.", { taskId: task.id });
          }
          return { task, threadId: null, dispatchFailed: false };
        }
        const active = previous.task;
        // Every start waits out a fleet pause, so "verified" means nothing can start here. An
        // automatic one stays due, and runs under the usual missed-run rules after the release.
        const heldByFleetPause = Effect.gen(function* () {
          if (!(yield* isFleetHeld)) return undefined;
          if (trigger === "manual") {
            return yield* taskError(FLEET_PAUSE_RUN_NOW_REFUSAL, { taskId: task.id });
          }
          return { task: active, threadId: null, dispatchFailed: false, held: true } as const;
        });
        const fleetHeld = yield* heldByFleetPause;
        if (fleetHeld !== undefined) return fleetHeld;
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
          };
        const parsedNextRunAt =
          active.nextRunAt === null ? Option.none() : DateTime.make(active.nextRunAt);
        if (
          trigger === "scheduled" &&
          (!active.enabled ||
            Option.isNone(parsedNextRunAt) ||
            DateTime.toEpochMillis(parsedNextRunAt.value) > DateTime.toEpochMillis(startedAt))
        ) {
          return { task: active, threadId: null, dispatchFailed: false };
        }
        // A thread that stays busy would otherwise collect one copy of the
        // prompt per interval. A failed read falls through to the normal send.
        if (
          trigger === "scheduled" &&
          active.schedule.type !== "once" &&
          active.threadId !== null
        ) {
          const fixed = fire?.localFixedTime;
          const currentDemandId =
            fixed !== undefined &&
            fixed.origin !== null &&
            active.nextRunAt === task.nextRunAt &&
            active.shared?.runOn !== "one" &&
            isSameSchedule(fixed.origin.schedule, active.schedule)
              ? originalDemandId(
                  "scheduled-task",
                  hereEnvironmentId,
                  active.id,
                  fixed.incarnation,
                  "scheduled",
                  fixed.origin.at,
                )
              : null;
          const occurrence = yield* queuedOccurrence(
            active.id,
            ThreadId.make(active.threadId),
            currentDemandId,
          ).pipe(Effect.orElseSucceed(() => null));
          if (occurrence !== null) {
            yield* rescheduleMissedRun(
              active,
              startedAt,
              active.nextRunAt,
              "previous occurrence still queued",
              undefined,
              occurrence === "held" ? HELD_OCCURRENCE_ERROR : undefined,
            );
            return { task: active, threadId: null, dispatchFailed: false };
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

        // A webhook prompt was rendered from the row when the request arrived. A prompt file is
        // read for each run, and a failed read fails the run: it never runs an earlier read's text.
        const readPrompt: Effect.Effect<
          Result.Result<string, PromptFileReader.PromptFileReadError | ScheduledTaskError>
        > =
          webhook !== undefined
            ? Effect.succeed(Result.succeed(webhook.prompt))
            : active.promptFile == null
              ? Effect.succeed(Result.succeed(active.prompt))
              : Effect.result(
                  (trigger === "scheduled"
                    ? readScheduledPromptFile(active, active.promptFile.path)
                    : readRunPromptFile(active, active.promptFile.path)
                  ).pipe(Effect.map((read) => read.text)),
                );
        const holdAutomaticStart = Effect.gen(function* () {
          if (trigger === "scheduled") yield* holdForUpdate([active], startedAt, true);
          return { task: active, threadId: null, dispatchFailed: false, held: true } as const;
        });
        if (trigger !== "manual" && (yield* isUpdateDraining())) return yield* holdAutomaticStart;
        const selectTarget = Effect.gen(function* () {
          return active.threadId === null
            ? { type: "launch" as const, ...(yield* launchSelectionFor(active)) }
            : { type: "bound" as const, threadId: ThreadId.make(active.threadId) };
        });
        // A prompt fetch or account lookup can outlast the initial admission check.
        const prefetched =
          trigger === "scheduled" && active.promptFile != null ? yield* readPrompt : undefined;
        const automaticTarget = trigger === "manual" ? undefined : yield* selectTarget;
        if (automaticTarget !== undefined && !(yield* tryAdmitStart))
          return yield* holdAutomaticStart;
        // A pause can land while a prompt file or account is fetched.
        const heldSinceCheck = yield* heldByFleetPause;
        if (heldSinceCheck !== undefined) return heldSinceCheck;
        const scheduledFor =
          trigger === "scheduled" ? (fire?.scheduledFor ?? active.nextRunAt) : null;
        const started = {
          id: active.id,
          startedAtIso,
          trigger: recordTrigger,
          scheduledFor,
          webhookDeliveryId: webhook?.deliveryId ?? null,
          runId: runRecordId,
        };
        const fixedTime = fire?.localFixedTime;
        const begun =
          webhook !== undefined
            ? yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    yield* markRunning(started);
                    // Recovery must distinguish this delivery from other windows waiting on the same task.
                    yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'running' WHERE delivery_id = ${webhook.deliveryId}`;
                  }),
                )
                .pipe(
                  Effect.as({ demand: {}, runId: runRecordId }),
                  Effect.mapError((cause) =>
                    taskError("Could not start webhook run.", { taskId: task.id, cause }),
                  ),
                )
            : fixedTime === undefined
              ? yield* markRunning(started).pipe(Effect.as({ demand: {}, runId: runRecordId }))
              : yield* sql
                  .withTransaction(
                    Effect.gen(function* () {
                      const incarnation = yield* markRunning(started);
                      const demand = {
                        demandId:
                          fixedTime.origin !== null &&
                          fixedTime.incarnation === incarnation &&
                          active.nextRunAt === task.nextRunAt &&
                          active.shared?.runOn !== "one" &&
                          isSameSchedule(fixedTime.origin.schedule, active.schedule)
                            ? originalDemandId(
                                "scheduled-task",
                                hereEnvironmentId,
                                active.id,
                                incarnation,
                                "scheduled",
                                fixedTime.origin.at,
                              )
                            : null,
                      };
                      if (scheduledFor === null) return { demand, runId: runRecordId };
                      // Deletion clears this incarnation's history. Older commands used dispatch time, so
                      // match their projected demand or, for unknown attribution, the persisted cursor.
                      const prior = (yield* sql<{ run_id: string }>`
                        SELECT h.run_id FROM scheduled_task_runs h
                        JOIN orchestration_v2_projection_runs r ON r.thread_id = h.thread_id
                        WHERE h.task_id = ${active.id} AND h.trigger IN ('scheduled', 'catch_up')
                          AND substr(h.run_id, length(h.task_id) + 1, 7) <> ':fixed:'
                          AND json_extract(r.payload_json, '$.demandId') IS ${demand.demandId ?? null}
                          AND (${demand.demandId ?? null} IS NOT NULL OR h.scheduled_for = ${fixedTime.dispatchAt})
                          AND json_extract(r.payload_json, '$.userMessageId') = 'scheduled-task-message:' ||
                            CASE WHEN h.trigger = 'catch_up' AND substr(h.run_id, -9) = ':catch_up'
                              THEN substr(h.run_id, 1, length(h.run_id) - 9) || ':scheduled' ELSE h.run_id END
                        LIMIT 1
                      `.pipe(NodeSqliteClient.readOnly))[0];
                      const runId =
                        prior?.run_id ??
                        `${active.id}:fixed:${incarnation}:${demand.demandId ?? fixedTime.dispatchAt}:scheduled`;
                      // A replay takes the run it delivered, which only this lookup finds. Naming it in
                      // the marking transaction means a restart never leaves the task naming an id no
                      // run record has, which recovery would settle as cut and drop the delivered result.
                      yield* sql`UPDATE scheduled_tasks SET last_run_id = ${runId} WHERE task_id = ${active.id}`;
                      return { demand, runId };
                    }),
                  )
                  .pipe(
                    Effect.mapError((cause) =>
                      isScheduledTaskError(cause)
                        ? cause
                        : taskError("Could not mark schedule task as running.", {
                            taskId: task.id,
                            cause,
                          }),
                    ),
                  );
        // Set only once the mark committed, so a rolled-back attempt's error path cannot finish a
        // delivered run it never took over.
        runRecordId = begun.runId;
        const fireKey =
          webhook === undefined
            ? launchKey(runRecordId)
            : `${active.id}:webhook:${webhook.deliveryId}`;
        const commandId = CommandId.make(`scheduled-task:${fireKey}`);
        const messageId = promptMessageId(fireKey);
        yield* insertRunRecord({
          id: runRecordId,
          promptMessageId: messageId,
          taskId: active.id,
          trigger: recordTrigger,
          scheduledFor,
          startedAt: startedAtIso,
          completedAt: null,
          outcome: "running",
          failover: null,
          check: fire?.check,
        });
        yield* notifyChanged;
        const milestone = (name: LaunchJournal.LaunchMilestone["milestone"], detail?: string) =>
          journal.record({
            taskId: active.id,
            runId: runRecordId,
            milestone: name,
            ...(detail === undefined ? {} : { detail }),
          });
        yield* milestone("started", recordTrigger);

        // Every occurrence serves a demand: a retry or replay of it keeps the same one, and the
        // machines sharing a one-machine task name it by its slot, so a takeover keeps it too.
        const identity: { readonly demandId?: string | null } = begun.demand;
        const demand = {
          demandId:
            identity.demandId ??
            (fire?.oneMachineSlot === undefined
              ? originalDemandId("scheduled-task", hereEnvironmentId, active.id, fireKey)
              : originalDemandId("scheduled-task", active.id, "one", fire.oneMachineSlot)),
        };
        const read = prefetched ?? (yield* readPrompt);
        // A scheduled read can wait minutes for the network, so check memory again afterwards.
        const shortAfterRead =
          trigger === "scheduled" && active.promptFile != null && Result.isSuccess(read)
            ? yield* memoryAdmission.shortage
            : null;
        const prompt: typeof read =
          shortAfterRead === null
            ? Result.map(read, (text) =>
                RunConditionCheck.promptWithRunCondition(text, fire?.check),
              )
            : Result.fail(
                taskError(
                  `This machine's memory was short when the prompt file arrived (${MemoryAdmission.describeMemoryShortage(shortAfterRead)}), so the chat did not start.`,
                  { taskId: active.id },
                ),
              );
        const threadMode = scheduledTaskThreadMode(active);

        yield* milestone("prompt_ready", Result.isSuccess(prompt) ? "read" : "failed");

        // A bound thread can move to another project (No project to a project) while
        // this fires. Follow it; one move needs at most two retries. Same ids replay safely.
        const sendBound = (
          threadId: ThreadId,
          projectId: ProjectId,
          text: string,
          retries: number,
        ): ReturnType<typeof threadManagement.sendToThread> =>
          (trigger === "scheduled" ? boundFailover(active, threadId) : Effect.undefined).pipe(
            Effect.flatMap((modelSelection) =>
              threadManagement.sendToThread({
                projectId,
                commandId,
                threadId,
                messageId,
                scheduledTaskId: active.id,
                ...(modelSelection === undefined ? {} : { modelSelection }),
                ...demand,
                ...(active.routingConstraints == null
                  ? {}
                  : { routingConstraints: active.routingConstraints }),
                text,
                attachments: [],
                mode: "queue",
                ...(threadMode === "fresh_session" ? { freshContext: true } : {}),
                createdBy: active.createdBy,
                creationSource: active.creationSource,
              }),
            ),
            Effect.catchTags({
              ThreadManagementThreadNotFoundError: (error) =>
                retries === 0
                  ? Effect.fail(error)
                  : threadManagement.getThreadShell(threadId).pipe(
                      Effect.orElseSucceed(() => null),
                      Effect.flatMap((shell) =>
                        shell === null || shell.projectId === projectId
                          ? Effect.fail(error)
                          : sendBound(threadId, shell.projectId, text, retries - 1),
                      ),
                    ),
            }),
          );

        const target = automaticTarget ?? (yield* selectTarget);
        // Capture defects and interrupts too so dispatch failures still reach markCompleted.
        const result = Result.isFailure(prompt)
          ? Exit.fail(prompt.failure)
          : target.type === "launch"
            ? yield* Effect.exit(
                Effect.gen(function* () {
                  // A webhook delivery cut by a restart is replayed under its command id, and its
                  // launch finds the chat it started then.
                  const [receipt] =
                    fixedTime === undefined
                      ? []
                      : yield* sql<{ thread_id: string }>`
                    SELECT aggregate_id AS thread_id FROM orchestration_command_receipts
                    WHERE command_id = ${commandId} AND command_type = 'thread.create'
                      AND aggregate_kind = 'thread' AND status = 'accepted'
                  `.pipe(NodeSqliteClient.readOnly);
                  const threadId =
                    receipt !== undefined
                      ? ThreadId.make(receipt.thread_id)
                      : webhook === undefined
                        ? yield* ids.allocate.thread({ projectId: active.projectId })
                        : undefined;
                  if (threadId !== undefined) {
                    yield* nameRunChat(task.id, runRecordId, threadId);
                  }
                  yield* milestone("launching", threadId);
                  const launched = yield* threadLaunch.launch({
                    workKey: scheduledTaskWorkKey(active.id),
                    kind: "run",
                    commandId,
                    requestedAtMs: DateTime.toEpochMillis(startedAt),
                    onMilestone: (name, threadId) =>
                      journal.record({
                        taskId: active.id,
                        runId: runRecordId,
                        milestone: name,
                        threadId,
                      }),
                    ...(threadId === undefined ? {} : { threadId }),
                    projectId: active.projectId,
                    title: active.title,
                    modelSelection: target.selection,
                    runtimeMode: active.runtimeMode,
                    interactionMode: active.interactionMode,
                    workspaceStrategy: active.workspaceStrategy,
                    initialMessage: {
                      messageId,
                      scheduledTaskId: active.id,
                      ...demand,
                      ...(target.crossProviderFailoverFrom === undefined
                        ? {}
                        : { crossProviderFailoverFrom: target.crossProviderFailoverFrom }),
                      ...(active.routingConstraints == null
                        ? {}
                        : { routingConstraints: active.routingConstraints }),
                      text: prompt.success,
                      attachments: [],
                    },
                    createdBy: active.createdBy,
                    creationSource: active.creationSource,
                  });
                  if (threadMode !== "new_thread") yield* bindThread(active, launched.threadId);
                  yield* milestone("launched", launched.threadId);
                  return launched.threadId;
                }),
              )
            : yield* Effect.exit(
                sendBound(target.threadId, active.projectId, prompt.success, 2).pipe(
                  Effect.as(target.threadId),
                ),
              );

        if (
          webhook !== undefined &&
          result._tag === "Failure" &&
          Cause.hasInterruptsOnly<unknown>(result.cause)
        )
          return yield* Effect.interrupt;
        const runSucceeded = result._tag === "Success";
        if (webhook !== undefined && runSucceeded) yield* Ref.set(webhook.dispatched, true);
        const completedAt = yield* localNow;
        const failure = result._tag === "Failure" ? Cause.squash<unknown>(result.cause) : null;
        const routeFailure = isThreadLaunchError(failure) ? failure.cause : failure;
        if (
          webhook === undefined &&
          hasVendorExclusions(active.routingConstraints) &&
          isAutoRouteUnavailable(routeFailure)
        ) {
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* finishRunRecord(task.id, runRecordId, {
                completedAt: iso(completedAt),
                outcome: "skipped",
                error: routeFailure.detail,
                threadId: null,
              });
              yield* sql`
              UPDATE scheduled_tasks
              SET updated_at = ${iso(completedAt)},
                  next_run_at = CASE WHEN ${trigger !== "manual"} AND next_run_at IS ${active.nextRunAt}
                    THEN ${nextRunAt(active, completedAt)} ELSE next_run_at END,
                  last_run_id = ${previous.lastRunId},
                  last_run_trigger = ${previous.lastTrigger},
                  last_run_scheduled_for = ${active.lastRunScheduledFor ?? null},
                  last_run_webhook_delivery_id = ${previous.lastDeliveryId},
                  backoff_interval_ms = CASE WHEN next_run_at IS ${active.nextRunAt}
                    THEN ${previous.backoff} ELSE backoff_interval_ms END,
                  last_run_at = ${active.lastRunAt},
                  last_run_status = ${active.lastRunStatus},
                  last_run_error = ${active.lastRunError}
              WHERE task_id = ${task.id} AND last_run_id = ${runRecordId} AND last_run_status = 'running'
            `;
            }),
          );
          yield* milestone("skipped", "auto_route_unavailable");
          yield* notifyChanged;
          return {
            task: (yield* findTask(task.id)) ?? active,
            threadId: null,
            dispatchFailed: false,
          };
        }
        const lastRunStatus = runSucceeded ? ("succeeded" as const) : ("failed" as const);
        const lastRunError = runSucceeded
          ? null
          : Result.isFailure(prompt)
            ? prompt.failure.message
            : dispatchErrorMessage(result.cause);
        const threadId = runSucceeded ? result.value : null;
        yield* milestone("finished", lastRunStatus);
        // One transaction, so an edit cannot land between reading the schedule and
        // writing the next run computed from it. The origin is read first: it reads
        // files, and the transaction holds SQLite's writer lock.
        const origin = yield* readWebhookOrigin;
        const record = Effect.gen(function* () {
          const [row] = yield* getRows(task.id);
          const current = row === undefined ? null : yield* decodeRow(row, origin);
          const scheduleSource = current ?? task;
          // A replay of an occurrence whose prompt already arrived finds its run settled, which
          // finishRunRecord leaves as it is: that result, a reported `incomplete` included, is the task's.
          const settled = yield* settledRunResult(task.id, runRecordId);
          const status = settled?.outcome ?? lastRunStatus;
          const error = settled === null ? lastRunError : settled.error;
          const completed: ScheduledTask = {
            ...scheduleSource,
            updatedAt: iso(completedAt),
            lastRunAt: startedAtIso,
            // A manual run that starts before a one-time run must not use it up.
            nextRunAt: nextRunAt(
              scheduleSource,
              scheduleSource.schedule.type === "once" ? startedAt : completedAt,
            ),
            lastRunStatus: status,
            lastRunError: error,
            runCount: scheduleSource.runCount + 1,
            ...(threadId === null ? {} : { lastRunThreadId: threadId }),
          };
          if (current === null) return { recorded: completed, written: false };
          if (threadId !== null) {
            yield* recordRunThread(task.id, threadId, startedAtIso);
          }
          yield* finishRunRecord(task.id, runRecordId, {
            completedAt: completed.updatedAt,
            outcome: lastRunStatus,
            threadId,
            error: lastRunError,
            failover: target.type === "launch" && Result.isSuccess(prompt) ? target.failover : null,
            unresolvedFallbacks: target.type === "launch" ? target.unresolvedFallbacks : undefined,
          });
          // startedAtIso in the guard ensures this writes only to the row this
          // run marked as running — a task deleted mid-run and recreated with
          // the same id (idempotent commandId replay) must not be stamped.
          const completion = markCompleted({
            id: task.id,
            completedAtIso: completed.updatedAt,
            nextRunAtIso: completed.nextRunAt,
            status,
            error,
            startedAtIso,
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
          yield* recordRunOutcome(active.id, startedAtIso, threadId, messageId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not record scheduled run outcome", {
                taskId: active.id,
                cause,
              }),
            ),
            Effect.forkIn(serviceScope),
          );
        }
        // The stored row can belong to a replacement, so report this dispatch separately.
        return { task: recorded, threadId, dispatchFailed: !runSucceeded };
      }).pipe(
        Effect.onError((cause) =>
          // A run that shutdown cuts may still get its prompt to its chat, so startup recovery,
          // which can read the chat, settles both rows as it does after a crash.
          serviceScope.state._tag === "Closed"
            ? Effect.void
            : releaseStuckRun(task, startedAtIso, errorMessage(cause), webhook?.deliveryId).pipe(
                Effect.andThen(
                  localNow.pipe(
                    Effect.flatMap((now) =>
                      finishRunRecord(task.id, runRecordId, {
                        completedAt: iso(now),
                        outcome: "failed",
                        threadId: null,
                        error: errorMessage(cause),
                      }),
                    ),
                  ),
                ),
              ),
        ),
      );

      // Reserve and release as one bracket so an interrupt cannot leave the task marked busy.
      return yield* Effect.acquireUseRelease(
        Ref.modify(activeRuns, (active) => {
          if (active.has(task.id)) return [false, active] as const;
          const next = new Set(active);
          next.add(task.id);
          return [true, next] as const;
        }),
        (reserved) =>
          reserved
            ? Effect.scoped(run)
            : trigger !== "scheduled"
              ? Effect.fail(taskError("Schedule task is already running.", { taskId: task.id }))
              : Effect.succeed({ task, threadId: null, dispatchFailed: false }),
        (reserved) =>
          reserved
            ? Ref.update(activeRuns, (active) => {
                const next = new Set(active);
                next.delete(task.id);
                return next;
              })
            : Effect.void,
      );
    });

    const rescheduleMissedRun = Effect.fn("ScheduledTaskService.rescheduleMissedRun")(function* (
      task: ScheduledTask,
      now: DateTime.DateTime,
      missedAt: string | null,
      reason: "missed" | "next_run_sooner" | "previous occurrence still queued",
      // A skip decided from a read of the schedule, its catch-up choice and its drain hold only
      // lands while all three are still as read. A skip at dispatch has just read the task: undefined.
      observed: { readonly catchUp: number | null; readonly heldAt: string | null } | undefined,
      runError?: string,
    ) {
      const next = nextRunAt(task, now);
      // The run record joins the row's move, so a skip is reported only once its history commits.
      const skipped = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            if (observed !== undefined) {
              const [current] = yield* sql<{ schedule_json: string }>`
                SELECT schedule_json FROM scheduled_tasks WHERE task_id = ${task.id}
              `;
              if (
                !current ||
                !isSameSchedule(task.schedule, yield* decodeScheduleJson(current.schedule_json))
              ) {
                return false;
              }
            }
            // `task` can be a stale batch snapshot; a run or edit since then already moved the row on.
            const moved = yield* sql`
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
                      AND last_run_status IS NOT 'failed'
                    THEN ${runError} ELSE last_run_error END`
                  }
              WHERE task_id = ${task.id}
                AND next_run_at IS ${task.nextRunAt}
                AND last_run_at IS ${task.lastRunAt}
                ${
                  observed === undefined
                    ? sql``
                    : sql`
                AND ${occurrenceUnmoved(task)}
                AND created_at = ${task.createdAt} AND updated_at = ${task.updatedAt}
                AND (SELECT enabled FROM scheduled_task_catch_up WHERE task_id = ${task.id})
                  IS ${observed.catchUp}
                AND (SELECT held_at FROM scheduled_task_drain_holds
                     WHERE task_id = ${task.id} AND next_run_at = ${task.nextRunAt}) IS ${observed.heldAt}`
                }
              RETURNING task_id
            `;
            if (moved.length === 0) return false;
            yield* writeRunRecord({
              id: `${task.id}:${missedAt ?? task.nextRunAt}:skipped`,
              taskId: task.id,
              trigger: "scheduled",
              scheduledFor: missedAt,
              startedAt: iso(now),
              completedAt: iso(now),
              outcome: "skipped",
              skipReason: reason,
              ...(runError === undefined ? {} : { error: runError }),
              failover: null,
            });
            return true;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not reschedule missed schedule task run.", { taskId: task.id, cause }),
          ),
        );
      if (!skipped) return;
      yield* Effect.logInfo("Skipping schedule task run", {
        taskId: task.id,
        missedRunAt: missedAt,
        rescheduledTo: next,
        reason,
      });
      yield* notifyChanged;
    });

    // A check answers only for the occurrence it was started for, as it was read: a run, a pause,
    // a new time or another condition since then make the answer someone else's.
    const occurrenceUnmoved = (task: ScheduledTask) => sql`
      task_id = ${task.id} AND enabled = 1 AND last_run_status <> 'running'
        AND next_run_at = ${task.nextRunAt}
    `;
    const occurrenceAsChecked = (task: ScheduledTask, condition: RunConditionRow) => sql`
      ${occurrenceUnmoved(task)}
        AND EXISTS (
          SELECT 1 FROM scheduled_task_run_conditions
          WHERE task_id = ${task.id} AND command = ${condition.command}
            AND timeout_seconds = ${condition.timeout_seconds}
        )
    `;
    // After the task's check, a gate's skip guards on the row the check left and records its answer.
    const gateSkip = (task: ScheduledTask, checked: CheckedOccurrence | undefined) =>
      checked === undefined
        ? { unmoved: occurrenceUnmoved(task), details: {} }
        : {
            unmoved: occurrenceAsChecked(task, checked.condition),
            details: { startedAt: checked.startedAt, check: checked.check },
          };

    // Nothing ran, so the run columns stay. Other machines learn of the skip from its record,
    // so the schedule moves on only together with it, and only while `unmoved` still holds.
    const recordQuietSkip = Effect.fnUntraced(function* (
      task: ScheduledTask,
      fire: ScheduledFire,
      unmoved: ReturnType<typeof occurrenceUnmoved>,
      skip: {
        readonly reason: (typeof QUIET_SKIP_REASONS)[number] | "older_retry";
        readonly repoWaitKey?: string | null;
        readonly usageHold?: string;
        readonly next: string | null;
        readonly now: DateTime.DateTime;
        /** When judging the occurrence began, if before `now`. */
        readonly startedAt?: DateTime.DateTime;
        readonly ranOn?: EnvironmentId;
        readonly check?: ScheduledTaskRunCheck;
        readonly error?: string;
        readonly usageLimit?: ScheduledTaskRunUsageLimit;
        readonly memory?: MemoryShortage;
        readonly unresolvedFallbacks?: ReadonlyArray<ScheduledTaskRunUnresolvedFallback>;
      },
    ) {
      const {
        reason,
        next,
        now,
        startedAt = now,
        usageHold,
        repoWaitKey = null,
        ...details
      } = skip;
      const scheduledFor = fire.scheduledFor ?? task.nextRunAt;
      const skipped = yield* sql.withTransaction(
        Effect.gen(function* () {
          const moved = yield* sql`
            UPDATE scheduled_tasks SET next_run_at = ${next}, updated_at = ${iso(now)}, usage_hold_json = ${usageHold ?? null},
              repo_wait_key = ${repoWaitKey},
              repo_retry_at = ${repoWaitKey === null ? null : next},
              repo_wait_since = CASE
                WHEN ${repoWaitKey} IS NULL THEN NULL
                WHEN repo_wait_key = ${repoWaitKey} THEN repo_wait_since
                ELSE next_run_at
              END
            WHERE ${unmoved}
            RETURNING task_id
          `;
          if (moved.length === 0) return false;
          // Leaving room for an older retry moves the timer without claiming the cap was hit.
          if (reason === "older_retry") return true;
          yield* writeRunRecord({
            id: `${task.id}:${scheduledFor}:${reason}`,
            taskId: task.id,
            trigger: fire.catchUp ? "catch_up" : "scheduled",
            scheduledFor,
            startedAt: iso(startedAt),
            completedAt: iso(now),
            outcome: "skipped",
            skipReason: reason,
            failover: null,
            ...details,
          });
          return true;
        }),
      );
      if (skipped && reason === "older_retry") {
        yield* journal.record({ taskId: task.id, milestone: "deferred", detail: reason });
      } else if (skipped) {
        yield* journal.record({
          taskId: task.id,
          runId: `${task.id}:${scheduledFor}:${reason}`,
          milestone: "skipped",
          detail: reason,
        });
      }
      return skipped;
    });

    const recordNoWorkSkip = Effect.fn("ScheduledTaskService.recordNoWorkSkip")(function* (
      task: ScheduledTask,
      fire: ScheduledFire,
      condition: RunConditionRow,
      check: ScheduledTaskRunCheck,
      checkStartedAt: DateTime.DateTime,
    ) {
      const current = yield* findTask(task.id);
      if (current === null) return false;
      const now = yield* localNow;
      const skipped = yield* recordQuietSkip(task, fire, occurrenceAsChecked(task, condition), {
        reason: "no_work",
        next: nextRunAt(current, current.schedule.type === "once" ? checkStartedAt : now),
        now,
        startedAt: checkStartedAt,
        check,
      }).pipe(
        Effect.mapError((cause) =>
          taskError("Could not skip the schedule task run.", { taskId: task.id, cause }),
        ),
      );
      if (skipped) {
        yield* Effect.logInfo("Skipping a schedule task run its check found no work for", {
          taskId: task.id,
          scheduledFor: fire.scheduledFor ?? task.nextRunAt,
        });
      }
      return skipped;
    });

    /**
     * Skips an occurrence while this machine's memory reads short, so an automated run cannot
     * push it into a kernel panic. Nothing ran, so the run columns stay. A one-time task tries
     * again shortly instead of losing its only occurrence.
     */
    const skippedForMemory = Effect.fn("ScheduledTaskService.skippedForMemory")(function* (
      task: ScheduledTask,
      fire: ScheduledFire,
      checked?: CheckedOccurrence,
      liveShortage?: MemoryShortage,
    ) {
      const shortage = liveShortage ?? (yield* memoryAdmission.shortage);
      if (shortage === null) return false;
      const now = yield* localNow;
      const { unmoved, details } = gateSkip(task, checked);
      const skipped = yield* recordQuietSkip(task, fire, unmoved, {
        reason: "memory",
        next:
          task.schedule.type === "once"
            ? iso(DateTime.addDuration(now, ONCE_MEMORY_RETRY))
            : nextRunAt(task, now),
        now,
        memory: shortage,
        ...details,
      });
      if (skipped) {
        yield* Effect.logWarning("Skipping a schedule task run: this machine's memory is short", {
          taskId: task.id,
          scheduledFor: fire.scheduledFor ?? task.nextRunAt,
          memory: MemoryAdmission.describeMemoryShortage(shortage),
        });
        // No client may be watching, so the server dates the streak and warns once itself.
        yield* memoryStarvation.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not read the memory refusal streak", { cause }),
          ),
          Effect.forkIn(serviceScope),
        );
        yield* notifyChanged;
      }
      // A moved occurrence is someone else's now; the next poll judges it afresh.
      return true;
    });

    const capExemptionOf = (taskId: ScheduledTaskId) =>
      sql<{ readonly exemption: string }>`
        SELECT exemption FROM scheduled_task_cap_exemption WHERE task_id = ${taskId}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => Option.getOrNull(decodeCapExemption(rows[0]?.exemption))),
      );

    const routingConstraintsJsonOf = (taskId: ScheduledTaskId) =>
      sql<{ readonly constraints_json: string }>`
        SELECT constraints_json FROM scheduled_task_routing_constraints WHERE task_id = ${taskId}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => rows[0]?.constraints_json ?? null),
      );

    const repoAdmissionInput = Effect.fnUntraced(function* (task: ScheduledTask) {
      if (task.interactionMode === "plan") return null;
      const exemption = yield* capExemptionOf(task.id).pipe(Effect.orElseSucceed(() => null));
      if (exemption === "broken_main" || exemption === "incident") {
        return {
          projectId: task.projectId,
          exempt: true,
        } satisfies RepoConcurrencyAdmission.RepoConcurrencyCheckInput;
      }
      return {
        projectId: task.projectId,
        scheduledPurpose: exemption === "drain" ? "drain" : "implementation",
        // A bound run wakes its thread in the checkout it already works in; a new thread starts
        // in the worktree the task names.
        ...(task.threadId === null || scheduledTaskThreadMode(task) === "new_thread"
          ? task.workspaceStrategy.type === "existing_worktree"
            ? { checkoutPath: task.workspaceStrategy.worktreePath }
            : {}
          : { wakeThreadId: task.threadId }),
      } satisfies RepoConcurrencyAdmission.RepoConcurrencyCheckInput;
    });

    // A retry may still be on its timer or running its check when a newer schedule sees room.
    // Leave one slot for each older waiter, but never hold a spare slot or a wake that needs none.
    const yieldsToCapacityRetry = Effect.fn("ScheduledTaskService.yieldsToCapacityRetry")(
      function* (
        task: ScheduledTask,
        input: RepoConcurrencyAdmission.RepoConcurrencyCheckInput,
        decision: RepoConcurrencyAdmission.RepoConcurrencyDecision,
      ) {
        if (
          input.scheduledPurpose !== "implementation" ||
          decision.repoKey === null ||
          decision.requestedCount === 0
        ) {
          return false;
        }
        const spare = decision.limit - decision.activeCount - decision.requestedCount;
        const inProgress = [
          ...(yield* Ref.get(runChecks)).keys(),
          ...(yield* Ref.get(backgroundRuns)),
        ];
        const now = iso(yield* localNow);
        const older = yield* sql`
          SELECT 1 FROM scheduled_tasks
          WHERE repo_wait_key = ${decision.repoKey} AND repo_wait_since IS NOT NULL
            AND enabled = 1 AND last_run_status <> 'running'
            AND (next_run_at >= ${now} OR ${sql.in("task_id", inProgress)})
            AND (repo_wait_since, task_id) < (
              SELECT COALESCE(repo_wait_since, next_run_at), task_id
              FROM scheduled_tasks WHERE task_id = ${task.id}
            )
          LIMIT 1 OFFSET ${Math.max(0, spare)}
        `.pipe(NodeSqliteClient.readOnly);
        return older.length > 0;
      },
    );

    const recordRepoCapacityDeferral = Effect.fn("ScheduledTaskService.recordRepoCapacityDeferral")(
      function* (
        task: ScheduledTask,
        fire: ScheduledFire,
        decision: RepoConcurrencyAdmission.RepoConcurrencyDecision,
        checked?: CheckedOccurrence,
      ) {
        if (decision.memoryShortage !== undefined) {
          return yield* skippedForMemory(task, fire, checked, decision.memoryShortage);
        }
        const now = yield* localNow;
        const retryAt = iso(DateTime.addDuration(now, REPO_CAPACITY_RETRY));
        const following = nextRunAt(task, now);
        const next =
          task.schedule.type === "once" ||
          following === null ||
          Date.parse(retryAt) < Date.parse(following)
            ? retryAt
            : following;
        const { unmoved, details } = gateSkip(task, checked);
        const skipped = yield* recordQuietSkip(task, fire, unmoved, {
          reason: decision.allowed ? "older_retry" : "repo_capacity",
          repoWaitKey: decision.repoKey,
          next,
          now,
          ...details,
        });
        if (skipped) {
          yield* Effect.logInfo(
            decision.allowed
              ? "Deferring a schedule task run for an older retry"
              : "Deferring a schedule task run: repository concurrency cap reached",
            {
              taskId: task.id,
              projectId: task.projectId,
              scheduledFor: fire.scheduledFor ?? task.nextRunAt,
              gate: decision.allowed ? "older_retry" : (decision.gateFailure ?? "repo_capacity"),
              activeCount: decision.activeCount,
              limit: decision.limit,
              repoKey: decision.repoKey,
              retryAt: next,
            },
          );
          yield* notifyChanged;
        }
        return true;
      },
    );

    /**
     * Defers an automated scheduled occurrence while the task's repository is at or above its
     * concurrent implementation thread cap across linked machines. Nothing ran, so the run columns
     * stay and the occurrence retries shortly once a slot frees.
     */
    const skippedForRepoCapacity = Effect.fn("ScheduledTaskService.skippedForRepoCapacity")(
      function* (task: ScheduledTask, fire: ScheduledFire, checked?: CheckedOccurrence) {
        if (Option.isNone(repoConcurrencyAdmission)) return false;
        const input = yield* repoAdmissionInput(task);
        if (input === null) return false;
        const decision = yield* repoConcurrencyAdmission.value.check(input);
        if (decision.allowed && !(yield* yieldsToCapacityRetry(task, input, decision))) {
          return false;
        }
        return yield* recordRepoCapacityDeferral(task, fire, decision, checked);
      },
      (effect, task) =>
        effect.pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning(
                "Could not check repository concurrency cap for schedule task run",
                {
                  taskId: task.id,
                  cause,
                },
              ).pipe(Effect.as(false)),
          ),
        ),
    );

    /**
     * Serializes an automated scheduled launch against concurrent admissions on the same
     * repository via `withReservation`. When capacity is full, records a quiet `repo_capacity`
     * deferral without running `run`. Non-interrupt admission failures fail open so the task
     * still runs; failures from `run` propagate unchanged.
     */
    const runWithRepoCapacitySlot = Effect.fn("ScheduledTaskService.runWithRepoCapacitySlot")(
      function* <A, E, R>(
        task: ScheduledTask,
        fire: ScheduledFire,
        run: () => Effect.Effect<A, E, R>,
        checked?: CheckedOccurrence,
      ) {
        const input = Option.isNone(repoConcurrencyAdmission)
          ? null
          : yield* repoAdmissionInput(task);
        if (Option.isNone(repoConcurrencyAdmission) || input === null) {
          yield* run();
          return "ran" as const;
        }
        const admission = repoConcurrencyAdmission.value;
        const outcome = yield* admission
          .withReservation(
            input,
            () => Effect.exit(run()),
            (decision) => yieldsToCapacityRetry(task, input, decision),
          )
          .pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.logWarning(
                  "Could not check repository concurrency cap for schedule task run",
                  {
                    taskId: task.id,
                    cause,
                  },
                ).pipe(Effect.as(null)),
            ),
          );
        if (outcome === null) {
          yield* run();
          return "ran" as const;
        }
        if (!outcome.admitted) {
          yield* recordRepoCapacityDeferral(task, fire, outcome.decision, checked).pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.logWarning(
                  "Could not record repository concurrency deferral for schedule task run",
                  {
                    taskId: task.id,
                    cause,
                  },
                ),
            ),
          );
          return "skipped" as const;
        }
        if (outcome.value._tag === "Failure") {
          return yield* Effect.failCause(outcome.value.cause);
        }
        return "ran" as const;
      },
    );

    /**
     * Why a run of `task` must wait for usage, or null when it can start. A due run and a waiting
     * one are judged alike; `cachedOnly` judges without probing providers.
     */
    const usageBlockFor = Effect.fn("ScheduledTaskService.usageBlockFor")(function* (
      task: ScheduledTask,
      options: { readonly cachedOnly: boolean },
    ) {
      if (Option.isNone(accountRouting)) return null;
      const delegates = task.delegateProviders ?? [];
      const boundThread =
        task.threadId !== null ? yield* readBoundThread(ThreadId.make(task.threadId)) : null;
      const boundAutoThread =
        boundThread !== null && isAutoThread(boundThread) ? boundThread : null;
      const boundSelection = boundAutoThread === null ? boundThread?.modelSelection : undefined;
      const continuation =
        boundThread === null ? undefined : continuationRouting(boundThread, task);
      const selection =
        task.threadId === null
          ? launchModelSelection(yield* readSettings, task)
          : (boundSelection ?? null);
      if (selection === null && boundAutoThread === null && delegates.length === 0) return null;
      const block = yield* accountRouting.value.scheduledRunBlock({
        selection,
        projectId: boundThread?.projectId ?? task.projectId,
        delegates,
        ...(task.threadId === null && task.fallbackModelSelections !== undefined
          ? { fallbackModelSelections: task.fallbackModelSelections }
          : {}),
        ...(boundThread === null ? {} : { requesterThreadId: boundThread.id }),
        ...(continuation === undefined ? {} : { continuation }),
        cachedOnly: options.cachedOnly,
      });
      if (!quotaRouting) return block;
      let checkAutoAvailability = selection?.quotaAwareAuto === true;
      let autoRequiredOptions = selection?.options;
      if (!checkAutoAvailability && boundAutoThread !== null) {
        const started =
          boundAutoThread.activeProviderThreadId !== null || boundAutoThread.latestRunId !== null;
        if (!started || hasVendorExclusions(task.routingConstraints)) {
          checkAutoAvailability = started || boundAutoThread.modelSelection.quotaAwareAuto === true;
          autoRequiredOptions = started ? undefined : boundAutoThread.modelSelection.options;
        } else {
          const owner = pinnedModelSelection(
            boundAutoThread.modelSelection.quotaAwareAuto
              ? (boundAutoThread.latestRunModelSelection ?? boundAutoThread.modelSelection)
              : boundAutoThread.modelSelection,
          );
          const routed =
            accountRouting.value.routeStartedAuto !== undefined
              ? yield* accountRouting.value.routeStartedAuto({
                  selection: owner,
                  projectId: boundAutoThread.projectId,
                  scheduled: true,
                  background: true,
                  requesterThreadId: boundAutoThread.id,
                })
              : ({ kind: "stay", selection: owner } as const);
          if (routed.kind === "reroute") {
            checkAutoAvailability = true;
            autoRequiredOptions = undefined;
          }
        }
      }
      if (!checkAutoAvailability) return block;
      const recovery = yield* quotaRouting.availability({
        projectId: boundAutoThread?.projectId ?? task.projectId,
        ...(boundAutoThread === null ? {} : { requesterThreadId: boundAutoThread.id }),
        workClass: "scheduled",
        ...(task.routingConstraints == null ? {} : { routingConstraints: task.routingConstraints }),
        ...(boundAutoThread?.worktreePath != null
          ? { cwd: boundAutoThread.worktreePath }
          : task.workspaceStrategy.type === "existing_worktree"
            ? { cwd: task.workspaceStrategy.worktreePath }
            : {}),
        ...(autoRequiredOptions === undefined ? {} : { requiredOptions: autoRequiredOptions }),
        accepts: (provider) =>
          !provider.supportedRuntimeModes?.length ||
          provider.supportedRuntimeModes.includes(boundAutoThread?.runtimeMode ?? task.runtimeMode),
        cachedOnly: options.cachedOnly,
      });
      const exclusions = recovery.kind === "ready" ? undefined : recovery.exclusions;
      if (
        (recovery.kind === "measured" || recovery.kind === "estimated") &&
        // An unknown end outlasts any measured recovery.
        (!block || (block.until !== null && Date.parse(block.until) < recovery.atMs))
      ) {
        const unresolvedFallbacks =
          block?.unresolvedFallbacks ?? (yield* unresolvedFallbacksFor(task));
        return {
          driver: recovery.driver,
          until: DateTime.formatIso(DateTime.makeUnsafe(recovery.atMs)),
          accounts: recovery.accounts ?? [recovery.selection.instanceId],
          ...(unresolvedFallbacks.length > 0 ? { unresolvedFallbacks } : {}),
          ...(exclusions === undefined ? {} : { exclusions }),
        };
      }
      if (recovery.kind === "usage_limited" && (!block || block.until !== null)) {
        const unresolvedFallbacks =
          block?.unresolvedFallbacks ?? (yield* unresolvedFallbacksFor(task));
        return {
          driver: recovery.driver,
          until: null,
          accounts: recovery.accounts,
          ...(unresolvedFallbacks.length > 0 ? { unresolvedFallbacks } : {}),
          ...(exclusions === undefined ? {} : { exclusions }),
        };
      }
      if (
        recovery.kind === "unknown" &&
        block === null &&
        hasVendorExclusions(task.routingConstraints)
      ) {
        return {
          autoRouteUnavailable:
            "Auto has no eligible provider available for this scheduled task." +
            describeAutoRouteExclusions(exclusions),
        };
      }
      return block && exclusions !== undefined ? { ...block, exclusions } : block;
    });

    /**
     * Skips an occurrence while every account it could start on, or of a delegate provider it
     * needs, is out of usage; nothing ran, so the run columns stay. A one-time task waits for room,
     * since its only occurrence would be lost. A check needs no model and never holds a run back,
     * so a task with one is judged only once its check found work (`checked`).
     */
    const skippedForUsage = Effect.fn("ScheduledTaskService.skippedForUsage")(
      function* (task: ScheduledTask, fire: ScheduledFire, checked?: CheckedOccurrence) {
        // Due rows come without the default model or delegate providers, so read the task afresh.
        const current = yield* findTask(task.id);
        if (current === null) return false;
        if (checked === undefined && current.runCondition != null) return false;
        const block = yield* usageBlockFor(current, { cachedOnly: false });
        if (block === null) return false;
        const now = yield* localNow;
        const following = nextRunAt(current, now);
        const gate = gateSkip(task, checked);
        const unmoved = fire.localFixedTime
          ? sql`${gate.unmoved}
          AND COALESCE(incarnation_id, created_at) = ${fire.localFixedTime.incarnation}
          AND updated_at = ${current.updatedAt}`
          : gate.unmoved;
        if ("autoRouteUnavailable" in block) {
          const skipped = yield* recordQuietSkip(task, fire, unmoved, {
            reason: "auto_route_unavailable",
            error: block.autoRouteUnavailable,
            next: following,
            now,
            ...gate.details,
          });
          if (skipped) yield* notifyChanged;
          return true;
        }
        // A daily task would lose its whole day to a limit that lifts within it, so a fixed-time
        // task that catches up runs once the room returns, unless its next time comes first.
        const waitsForRoom =
          current.schedule.type === "once" ||
          (current.schedule.type === "fixed_time" &&
            block.until !== null &&
            (current.catchUpMissedRun ?? defaultCatchUpMissedRun(current.schedule)) &&
            (following === null || Date.parse(block.until) < Date.parse(following)));
        const skipped = yield* recordQuietSkip(task, fire, unmoved, {
          reason: "usage_limited",
          ...(fire.localFixedTime &&
          block.until !== null &&
          (waitsForRoom || following === block.until)
            ? {
                usageHold: encodeUsageHold({
                  until: block.until,
                  dispatchAt: waitsForRoom ? fire.localFixedTime.dispatchAt : block.until,
                  heldOccurrence: waitsForRoom
                    ? fire.localFixedTime.origin
                    : {
                        at: block.until,
                        schedule: current.schedule,
                        timeZone: DateTime.zoneMakeLocal().id,
                      },
                }),
              }
            : {}),
          next: waitsForRoom ? block.until : following,
          now,
          ...gate.details,
          usageLimit: {
            driver: block.driver,
            until: block.until,
            ...("exclusions" in block ? { exclusions: block.exclusions } : {}),
          },
          ...(block.unresolvedFallbacks?.length
            ? { unresolvedFallbacks: block.unresolvedFallbacks }
            : {}),
        });
        if (skipped) {
          yield* Effect.logInfo(
            "Skipping a timed task occurrence because provider usage is limited",
            {
              taskId: task.id,
              scheduledFor: fire.scheduledFor ?? task.nextRunAt,
              driver: block.driver,
              accounts: block.accounts,
              until: block.until,
              ...(block.unresolvedFallbacks?.length
                ? { unresolvedFallbacks: block.unresolvedFallbacks }
                : {}),
            },
          );
          yield* notifyChanged;
        }
        // A moved occurrence is someone else's now; the next poll judges it afresh.
        return true;
      },
      (effect, task) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not check the accounts a schedule task run needs", {
              taskId: task.id,
              cause,
            }).pipe(Effect.as(false)),
          ),
        ),
    );

    /**
     * The chats of the task's newest runs here that still work, delegated tasks included, and
     * whether each stalled. Every count reads them again, since an ended chat can resume; one that
     * could not be read does not count.
     */
    const liveRunThreads = Effect.fn("ScheduledTaskService.liveRunThreads")(function* (
      taskId: ScheduledTaskId,
    ) {
      const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM scheduled_task_runs
        WHERE task_id = ${taskId} AND thread_id IS NOT NULL
        GROUP BY thread_id
        ORDER BY MAX(started_at) DESC
        LIMIT ${LIVE_RUN_CHECK_LIMIT}
      `.pipe(NodeSqliteClient.readOnly);
      const now = yield* localNow;
      const checkThread = Effect.fnUntraced(function* (threadId: ThreadId) {
        const records = yield* threadManagement.getThreadRecords(threadId, [
          "runs",
          "subagents",
          "providerThreads",
        ]);
        if (records.thread.deletedAt !== null) return [];
        if (!(yield* ThreadManagementService.threadStillWorking(threadManagement, records))) {
          return [];
        }
        const stalled = yield* ThreadManagementService.stalledWork(
          threadManagement,
          records,
          now,
        ).pipe(
          // Unknown counts as working, so a failed check never starts a run beside it.
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not check whether a scheduled task run stalled", {
              taskId,
              threadId,
              cause,
            }).pipe(Effect.as(undefined)),
          ),
        );
        return [{ threadId, stalled }];
      });
      const live = yield* Effect.forEach(
        rows,
        ({ thread_id: threadId }) =>
          checkThread(ThreadId.make(threadId)).pipe(
            // A rebuild drops a deleted chat's projection.
            Effect.catchIf(Orchestrator.isThreadNotFound, () => Effect.succeed([])),
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not check whether a scheduled task run is working", {
                taskId,
                threadId,
                cause,
              }).pipe(Effect.as([])),
            ),
          ),
        { concurrency: 4 },
      );
      return live.flat();
    });

    // Nobody may be watching the chat, and waiting for it would hold back every later run.
    const stopStalledRun = Effect.fnUntraced(function* (
      taskId: ScheduledTaskId,
      threadId: ThreadId,
      stalled: StalledWork,
    ) {
      const hours = Math.floor(stalled.quietMs / (60 * MINUTE_MS));
      const reason = `Stopped: nothing happened in this chat for ${hours} hours, so it no longer holds back the runs of this scheduled task.`;
      yield* threadManagement.dispatch({
        type: "thread.stop",
        commandId: CommandId.make(
          `server:scheduled-stall-stop:${taskId}:${threadId}:${DateTime.toEpochMillis(stalled.since)}`,
        ),
        threadId,
        reason,
      });
      yield* keepRunHistory(
        sql`
          UPDATE scheduled_task_runs SET outcome = 'failed', error = ${reason}
          WHERE task_id = ${taskId} AND thread_id = ${threadId} AND outcome = 'succeeded'
        `,
        taskId,
      );
      yield* Effect.logWarning("Stopped a scheduled task run's chat that made no progress", {
        taskId,
        threadId,
        quietMs: stalled.quietMs,
      });
      yield* notifyChanged;
    });

    /**
     * The chats of the task's runs here that still work. A stalled one no longer counts and is
     * stopped; one with nothing left to stop, such as a held queue, is left as it is.
     */
    const workingRunsHere = Effect.fnUntraced(function* (taskId: ScheduledTaskId) {
      const live = yield* liveRunThreads(taskId);
      for (const { threadId, stalled } of live) {
        if (stalled?.stoppable === true) yield* stopStalledRun(taskId, threadId, stalled);
      }
      return live.flatMap(({ threadId, stalled }) => (stalled === undefined ? [threadId] : []));
    });

    const liveRunLimitOf = Effect.fnUntraced(function* (taskId: ScheduledTaskId) {
      const [stored] = yield* sql<{ readonly max_live_runs: number }>`
        SELECT max_live_runs FROM scheduled_task_live_run_limit WHERE task_id = ${taskId}
      `.pipe(NodeSqliteClient.readOnly);
      return stored?.max_live_runs ?? DEFAULT_SCHEDULED_TASK_MAX_LIVE_RUNS;
    });

    /** Thread-bound tasks queue behind their thread, and a one-time task keeps its only occurrence. */
    const limitsLiveRuns = (task: Pick<ScheduledTask, "threadId" | "schedule">) =>
      task.threadId === null && task.schedule.type !== "once" && task.schedule.type !== "webhook";

    /** A machine that waits its turn may never take the occurrence, so it stops its stalled runs now. */
    const stopStalledRunsHere = Effect.fn("ScheduledTaskService.stopStalledRunsHere")(
      function* (task: ScheduledTask) {
        if (limitsLiveRuns(task)) yield* workingRunsHere(task.id);
      },
      (effect, task) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not check whether a scheduled task's runs stalled", {
              taskId: task.id,
              cause,
            }),
          ),
        ),
    );

    /**
     * Skips an occurrence while as many of the task's runs as its limit allows still work: those
     * here, and for a one-machine task those `elsewhere` reports. A stalled run here is stopped and
     * does not count. A failed check never holds a run back.
     */
    const skippedAtLiveRunLimit = Effect.fn("ScheduledTaskService.skippedAtLiveRunLimit")(
      function* (
        task: ScheduledTask,
        fire: ScheduledFire,
        elsewhere: SharedTaskPeerCheck.PeerCheckResult["liveRunsElsewhere"],
      ) {
        if (!limitsLiveRuns(task)) return false;
        // Due rows come without side tables, so the limit is read here.
        const limit = yield* liveRunLimitOf(task.id);
        const here = yield* workingRunsHere(task.id);
        const onPeers = elsewhere.reduce((sum, peer) => sum + peer.liveRuns, 0);
        if (here.length + onPeers < limit) return false;
        // Names a machine only when this one's own runs leave room.
        const ranOn = here.length >= limit ? undefined : elsewhere[0]?.environmentId;
        const now = yield* localNow;
        const skipped = yield* recordQuietSkip(task, fire, occurrenceUnmoved(task), {
          reason: "live_run_limit",
          next: nextRunAt(task, now),
          now,
          ...(ranOn === undefined ? {} : { ranOn }),
        });
        if (skipped) {
          yield* Effect.logInfo("Skipping a schedule task run: its live-run limit is reached", {
            taskId: task.id,
            scheduledFor: fire.scheduledFor ?? task.nextRunAt,
            limit,
            liveThreadIds: here,
            elsewhere,
          });
          yield* notifyChanged;
        }
        // A moved occurrence is someone else's now; the next poll judges it afresh.
        return true;
      },
      (effect, task) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not check a schedule task's live-run limit", {
              taskId: task.id,
              cause,
            }).pipe(Effect.as(false)),
          ),
        ),
    );

    const liveRuns: ScheduledTaskService["Service"]["liveRuns"] = (task) =>
      limitsLiveRuns(task)
        ? liveRunThreads(task.id).pipe(
            // Read only: the machine the chat runs on stops it at its next occurrence.
            Effect.map((threads) => threads.filter(({ stalled }) => stalled === undefined).length),
            Effect.mapError((cause) =>
              taskError("Could not count the task's live runs.", { taskId: task.id, cause }),
            ),
          )
        : Effect.succeed(null);

    /** "ran" when the answer started a chat, which tells lists itself. */
    const checkThenRun = Effect.fn("ScheduledTaskService.checkThenRun")(function* (
      task: ScheduledTask,
      fire: ScheduledFire,
      condition: RunConditionRow,
      checkStartedAt: DateTime.DateTime,
    ) {
      // The check runs where the project lives; it never gets a worktree of its own.
      const project = yield* projects.getById(task.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const check: ScheduledTaskRunCheck =
        project === undefined
          ? {
              outcome: "failed",
              failure: "not_started",
              exitCode: null,
              detail: "The task's project was not found on this machine.",
            }
          : yield* runConditionCheck.run({
              command: condition.command,
              timeoutSeconds: condition.timeout_seconds,
              cwd: project.workspaceRoot,
            });
      // A pause that landed during the check leaves the occurrence due, judged afresh after it.
      if (yield* isFleetHeld) return "stale" as const;
      if (check.outcome === "skip") {
        if (yield* recordNoWorkSkip(task, fire, condition, check, checkStartedAt)) {
          return "skipped" as const;
        }
      } else {
        const unchanged = yield* sql`
          SELECT 1 FROM scheduled_tasks WHERE ${occurrenceAsChecked(task, condition)}
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError((cause) =>
            taskError("Could not load schedule task.", { taskId: task.id, cause }),
          ),
        );
        if (unchanged.length > 0) {
          const checked = { condition, check, startedAt: checkStartedAt };
          // A check can take minutes, so memory and repo capacity are judged again right before
          // the chat starts; usage is judged only now, since the check itself needs no model.
          if (yield* skippedForMemory(task, fire, checked)) return "skipped" as const;
          if (yield* skippedForUsage(task, fire, checked)) return "skipped" as const;
          return yield* runWithRepoCapacitySlot(
            task,
            fire,
            () => runTask(task, "scheduled", undefined, { ...fire, check }),
            checked,
          );
        }
      }
      // Once the check is off the list, the next poll judges the occurrence due then afresh.
      yield* Effect.logInfo("Dropping a run condition answer: its occurrence changed meanwhile", {
        taskId: task.id,
        scheduledFor: fire.scheduledFor ?? task.nextRunAt,
        outcome: check.outcome,
      });
      return "stale" as const;
    });

    /**
     * A scheduled occurrence: a task with a run condition runs it first, and a task with a prompt
     * file fetches it, both in the background, so a slow check or fetch holds up no other due
     * task. Run now and webhooks start their run directly.
     */
    const startScheduledRun = Effect.fn("ScheduledTaskService.startScheduledRun")(function* (
      task: ScheduledTask,
      fire: ScheduledFire,
      options?: { readonly repoCapacityPrechecked?: boolean },
    ) {
      // Due rows come without either, so look both up.
      const [condition] = yield* sql<RunConditionRow>`
        SELECT command, timeout_seconds FROM scheduled_task_run_conditions WHERE task_id = ${task.id}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) =>
          taskError("Could not read the task's run condition.", { taskId: task.id, cause }),
        ),
      );
      if (condition === undefined) {
        const run = runWithRepoCapacitySlot(task, fire, () =>
          runTask(task, "scheduled", undefined, fire),
        ).pipe(Effect.asVoid);
        const readsFile = yield* sql`
          SELECT 1 FROM scheduled_task_prompt_files WHERE task_id = ${task.id}
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.map((rows) => rows.length > 0),
          Effect.mapError((cause) =>
            taskError("Could not read the task's prompt file.", { taskId: task.id, cause }),
          ),
        );
        if (!readsFile) return yield* run;
        const claimed = yield* Ref.modify(backgroundRuns, (runs) =>
          runs.has(task.id)
            ? ([false, runs] as const)
            : ([true, new Set(runs).add(task.id)] as const),
        );
        if (!claimed) return;
        yield* run.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Scheduled task run failed", { taskId: task.id, cause }),
          ),
          Effect.ensuring(
            Ref.update(backgroundRuns, (runs) => {
              const next = new Set(runs);
              next.delete(task.id);
              return next;
            }),
          ),
          Effect.forkIn(serviceScope),
        );
        return;
      }
      if (!options?.repoCapacityPrechecked && (yield* skippedForRepoCapacity(task, fire))) return;
      const checkStartedAt = yield* localNow;
      const claimed = yield* Ref.modify(runChecks, (checks) =>
        checks.has(task.id)
          ? ([false, checks] as const)
          : ([
              true,
              new Map(checks).set(task.id, {
                startedAt: iso(checkStartedAt),
                scheduledFor: fire.scheduledFor ?? task.nextRunAt,
              }),
            ] as const),
      );
      if (!claimed) return;
      yield* checkThenRun(task, fire, condition, checkStartedAt).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Scheduled task run condition failed", { taskId: task.id, cause }).pipe(
            Effect.as("failed" as const),
          ),
        ),
        Effect.ensuring(
          Ref.update(runChecks, (checks) => {
            const next = new Map(checks);
            next.delete(task.id);
            return next;
          }),
        ),
        // A started chat has told lists; anything else tells them once the check is off the list.
        Effect.flatMap((ended) => (ended === "ran" ? Effect.void : notifyChanged)),
        Effect.forkIn(serviceScope),
      );
    });

    const oneMachineWindowMs = (schedule: ScheduledTask["schedule"]) =>
      schedule.type === "interval"
        ? Math.min(schedule.everyMs / 2, ONE_MACHINE_WINDOW_CAP_MS)
        : ONE_MACHINE_WINDOW_CAP_MS;

    // Where this machine stands in the project's order. Every machine must count the same members,
    // so one missing from the stored order stores it with itself and its linked machines added,
    // in the order every machine derives alike; the change reaches the others like any order edit.
    const oneMachinePlan = Effect.fn("ScheduledTaskService.oneMachinePlan")(function* (
      sharing: ScheduledTaskSharing,
    ) {
      const key = scheduledTaskSharedProjectKey(sharing.project);
      const known = defaultScheduledTaskMachineOrder([
        hereEnvironmentId,
        ...(yield* peerCheck.linkedEnvironmentIds),
      ]);
      const { stored, order, witness } = yield* sql.withTransaction(
        Effect.gen(function* () {
          const storedRow = yield* readMachineOrder(key);
          const storedOrder = storedRow?.order ?? [];
          const storedWitness = scheduledTaskMachineOrderWitness(storedRow);
          const order = [...storedOrder, ...known.filter((id) => !storedOrder.includes(id))];
          if (storedOrder.includes(hereEnvironmentId)) {
            return { stored: storedOrder, order, witness: storedWitness };
          }
          // Machines appended unasked have not confirmed the witness, and this path can't wait on them.
          const witness =
            machinesToConfirm(order, storedWitness, {
              witness: storedWitness,
              witnessed: storedOrder,
            }).length > 0
              ? null
              : storedWitness;
          yield* writeMachineOrder({
            project: sharing.project,
            order,
            witnessEnvironmentId: witness,
            revision: yield* stampOrderRevision(key),
          });
          return { stored: order, order, witness };
        }),
      );
      const excluded = new Set<string>(sharing.excludedEnvironmentIds);
      const effective = order.filter((id) => !excluded.has(id));
      const index = effective.indexOf(hereEnvironmentId);
      return {
        order: effective,
        // A witness the task excludes keeps no copy and never runs it, but still answers claims.
        members: stored.filter((id) => !excluded.has(id) || id === witness),
        witness,
        rank: index === -1 ? effective.length : index,
      } satisfies OneMachinePlan;
    });

    // How many machines go before this one. The machine with the most free seats goes first, so a
    // run lands on an idle laptop rather than the busy server (AB#9763); a machine that did not
    // answer goes last. The stored order breaks ties and still decides who keeps a contested claim.
    const oneMachineWaitRank = Effect.fn("ScheduledTaskService.oneMachineWaitRank")(function* (
      plan: OneMachinePlan,
    ) {
      const seatShares = Option.isSome(repoConcurrencyAdmission)
        ? repoConcurrencyAdmission.value.seatShares
        : undefined;
      if (plan.rank >= plan.order.length || seatShares === undefined) return plan.rank;
      const { here, peers } = yield* seatShares;
      return plan.order.filter((id, index) => {
        const share = id === hereEnvironmentId ? undefined : peers.get(id);
        return share !== undefined && (share < here || (share === here && index < plan.rank));
      }).length;
    });

    // Undefined keeps the stored condition; null removes it.
    const writeRunCondition = (
      id: ScheduledTaskId,
      condition: ScheduledTaskRunCondition | null | undefined,
    ) =>
      condition === undefined
        ? Effect.void
        : condition === null
          ? sql`DELETE FROM scheduled_task_run_conditions WHERE task_id = ${id}`
          : sql`
              INSERT INTO scheduled_task_run_conditions (task_id, command, timeout_seconds)
              VALUES (${id}, ${condition.command}, ${condition.timeoutSeconds})
              ON CONFLICT (task_id) DO UPDATE SET
                command = excluded.command,
                timeout_seconds = excluded.timeout_seconds
            `.pipe(Effect.andThen(clearIntervalBackoff(id)));

    const writeCatchUp = (id: ScheduledTaskId, enabled: boolean | undefined) =>
      enabled === undefined
        ? Effect.void
        : sql`
            INSERT INTO scheduled_task_catch_up (task_id, enabled) VALUES (${id}, ${enabled ? 1 : 0})
            ON CONFLICT (task_id) DO UPDATE SET enabled = excluded.enabled
          `;

    const writeDelegateProviders = (
      id: ScheduledTaskId,
      drivers: ReadonlyArray<ProviderDriverKind> | undefined,
    ) =>
      drivers === undefined
        ? Effect.void
        : drivers.length === 0
          ? sql`DELETE FROM scheduled_task_delegate_providers WHERE task_id = ${id}`
          : sql`
              INSERT INTO scheduled_task_delegate_providers (task_id, providers_json)
              VALUES (${id}, ${encodeDelegateProvidersJson(drivers)})
              ON CONFLICT (task_id) DO UPDATE SET providers_json = excluded.providers_json
            `;

    const writeMaxLiveRuns = (id: ScheduledTaskId, limit: number | undefined) =>
      limit === undefined
        ? Effect.void
        : limit === DEFAULT_SCHEDULED_TASK_MAX_LIVE_RUNS
          ? sql`DELETE FROM scheduled_task_live_run_limit WHERE task_id = ${id}`
          : sql`
              INSERT INTO scheduled_task_live_run_limit (task_id, max_live_runs)
              VALUES (${id}, ${limit})
              ON CONFLICT (task_id) DO UPDATE SET max_live_runs = excluded.max_live_runs
            `;

    const writeCapExemption = (
      id: ScheduledTaskId,
      exemption: ScheduledTaskCapExemption | null | undefined,
    ) =>
      exemption === undefined
        ? Effect.void
        : exemption === null
          ? sql`DELETE FROM scheduled_task_cap_exemption WHERE task_id = ${id}`
          : sql`
              INSERT INTO scheduled_task_cap_exemption (task_id, exemption)
              VALUES (${id}, ${exemption})
              ON CONFLICT (task_id) DO UPDATE SET exemption = excluded.exemption
            `;

    const writeRoutingConstraints = (
      id: ScheduledTaskId,
      constraints: AutoRoutingConstraints | null | undefined,
    ) =>
      constraints === undefined
        ? Effect.void
        : constraints === null || !hasRoutingConstraints(constraints)
          ? sql`DELETE FROM scheduled_task_routing_constraints WHERE task_id = ${id}`
          : sql`
              INSERT INTO scheduled_task_routing_constraints (task_id, constraints_json)
              VALUES (${id}, ${encodeRoutingConstraintsJson(constraints)})
              ON CONFLICT (task_id) DO UPDATE SET constraints_json = excluded.constraints_json
            `;

    /** "keep" keeps the last read while the path stays the same; null drops it. */
    const writePromptFile = (
      id: ScheduledTaskId,
      path: string | null,
      read: { readonly at: string; readonly ref: string; readonly commit: string } | "keep" | null,
    ) =>
      path === null
        ? sql`DELETE FROM scheduled_task_prompt_files WHERE task_id = ${id}`
        : read === "keep"
          ? sql`
              INSERT INTO scheduled_task_prompt_files (task_id, path) VALUES (${id}, ${path})
              ON CONFLICT (task_id) DO UPDATE SET
                read_at = CASE WHEN path = excluded.path THEN read_at END,
                ref = CASE WHEN path = excluded.path THEN ref END,
                commit_sha = CASE WHEN path = excluded.path THEN commit_sha END,
                path = excluded.path
            `
          : read === null
            ? sql`
                INSERT INTO scheduled_task_prompt_files (task_id, path) VALUES (${id}, ${path})
                ON CONFLICT (task_id) DO UPDATE SET
                  path = excluded.path, read_at = NULL, ref = NULL, commit_sha = NULL
              `
            : sql`
              INSERT INTO scheduled_task_prompt_files (task_id, path, read_at, ref, commit_sha)
              VALUES (${id}, ${path}, ${read.at}, ${read.ref}, ${read.commit})
              ON CONFLICT (task_id) DO UPDATE SET
                path = excluded.path,
                read_at = excluded.read_at,
                ref = excluded.ref,
                commit_sha = excluded.commit_sha
            `;

    // A run may have read the file since the task was loaded, so a write that keeps the read
    // takes the text it found in the same transaction.
    const storedPrompt = (id: ScheduledTaskId) =>
      sql<{
        readonly prompt: string;
      }>`SELECT prompt FROM scheduled_tasks WHERE task_id = ${id}`.pipe(
        Effect.map((rows) => rows[0]?.prompt),
      );

    /** A label of undefined keeps the stored one, null removes the group with its mark. */
    const writeGroup = (
      id: ScheduledTaskId,
      label: string | null | undefined,
      mark: boolean | "keep",
    ) =>
      label === null
        ? sql`DELETE FROM scheduled_task_group WHERE task_id = ${id}`
        : label === undefined
          ? mark === "keep"
            ? Effect.void
            : sql`UPDATE scheduled_task_group SET paused_with_group = ${mark ? 1 : 0}
                  WHERE task_id = ${id}`
          : sql`
              INSERT INTO scheduled_task_group (task_id, label, paused_with_group)
              VALUES (${id}, ${label}, ${mark === true ? 1 : 0})
              ON CONFLICT (task_id) DO UPDATE SET
                label = excluded.label,
                paused_with_group = CASE WHEN ${mark === "keep" ? 1 : 0} = 1
                  THEN scheduled_task_group.paused_with_group
                  ELSE excluded.paused_with_group END
            `;

    const recordOneMachineDecision = (
      taskId: ScheduledTaskId,
      decision: ScheduledTaskOneMachineDecision,
    ) =>
      sql`
        INSERT INTO scheduled_task_one_machine_decision
          (task_id, decided_at, ran_on, unchecked_json, unconfirmed, other_version)
        VALUES (${taskId}, ${decision.at}, ${decision.ranOn},
          ${JSON.stringify(decision.unchecked)}, ${decision.unconfirmed === true ? 1 : 0},
          ${decision.otherVersion === true ? 1 : 0})
        ON CONFLICT (task_id) DO UPDATE SET
          decided_at = excluded.decided_at,
          ran_on = excluded.ran_on,
          unchecked_json = excluded.unchecked_json,
          unconfirmed = excluded.unconfirmed,
          other_version = excluded.other_version
      `;

    // A takeover changes the holder's own copy first, so every other copy may trust it; that copy
    // agrees only once this machine gave the occurrence up, skipped it after claiming, or its run
    // failed after reaching a chat. Age never counts: a run being claimed or started looks idle to
    // watchers, and one cut off while starting may have started its chat.
    const claimOccurrence: ScheduledTaskService["Service"]["claimOccurrence"] = Effect.fn(
      "ScheduledTaskService.claimOccurrence",
    )(function* (input) {
      const occurrenceMs = Date.parse(input.occurrence);
      if (!Number.isFinite(occurrenceMs)) {
        return yield* taskError("The occurrence is not a valid time.", { taskId: input.taskId });
      }
      const handingOn = input.holder !== input.by;
      if (handingOn && input.replaces !== input.by) {
        return yield* taskError("A machine may only claim a run for itself or hand on its own.", {
          taskId: input.taskId,
        });
      }
      const occurrence = iso(DateTime.makeUnsafe(occurrenceMs));
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const takenFromHere = input.replaces === hereEnvironmentId && input.by !== hereEnvironmentId;
      const agrees = !takenFromHere
        ? Effect.succeed(true)
        : sql<{ readonly gave_up: number; readonly failed_in_chat: number }>`
            SELECT
              EXISTS (
                SELECT 1 FROM scheduled_task_runs r
                WHERE r.task_id = ${input.taskId} AND r.scheduled_for = ${occurrence}
                  AND r.outcome = 'skipped'
                  AND (
                    r.skip_reason IN ('unconfirmed', 'ran_elsewhere', 'other_version')
                    -- A check that found work runs before these gates, so they can skip a held occurrence.
                    OR (
                      r.skip_reason IN ('memory', 'usage_limited', 'auto_route_unavailable')
                      AND r.started_at >= (
                        SELECT c.claimed_at FROM scheduled_task_occurrence_claims c
                        WHERE c.task_id = r.task_id AND c.occurrence_at = ${occurrence}
                          AND c.holder_environment_id = ${hereEnvironmentId}
                      )
                    )
                  )
              ) AS gave_up,
              COALESCE((
                SELECT scheduled_for = ${occurrence} AND thread_id IS NOT NULL
                FROM scheduled_task_runs
                WHERE task_id = ${input.taskId} AND outcome <> 'skipped'
                ORDER BY started_at DESC, run_id DESC LIMIT 1
              ), 0) AS failed_in_chat
          `.pipe(
            Effect.map(
              ([row]) =>
                row !== undefined &&
                (row.gave_up === 1 || (input.lastRunFailed === true && row.failed_in_chat === 1)),
            ),
          );
      const [row] = yield* sql
        .withTransaction(
          agrees.pipe(
            Effect.flatMap((agreed) =>
              handingOn
                ? sql`
                UPDATE scheduled_task_occurrence_claims
                SET holder_environment_id = ${input.holder}, claimed_at = ${iso(now)}
                WHERE task_id = ${input.taskId} AND occurrence_at = ${occurrence}
                  AND holder_environment_id = ${input.by}
              `
                : sql`
                INSERT INTO scheduled_task_occurrence_claims
                  (task_id, occurrence_at, holder_environment_id, claimed_at)
                VALUES (${input.taskId}, ${occurrence}, ${input.holder}, ${iso(now)})
                ON CONFLICT (task_id, occurrence_at) DO UPDATE SET
                  holder_environment_id = excluded.holder_environment_id,
                  claimed_at = excluded.claimed_at
                WHERE holder_environment_id <> excluded.holder_environment_id
                  AND holder_environment_id = ${input.replaces}
                  AND ${agreed ? 1 : 0} = 1
              `,
            ),
            Effect.andThen(sql`
              DELETE FROM scheduled_task_occurrence_claims
              WHERE claimed_at < ${iso(DateTime.makeUnsafe(nowMs - ONE_MACHINE_CLAIM_RETENTION_MS))}
            `),
            Effect.andThen(sql<{ readonly holder_environment_id: EnvironmentId }>`
              SELECT holder_environment_id FROM scheduled_task_occurrence_claims
              WHERE task_id = ${input.taskId} AND occurrence_at = ${occurrence}
            `),
          ),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not record who holds the scheduled task run.", {
              taskId: input.taskId,
              cause,
            }),
          ),
        );
      if (row === undefined) {
        return yield* taskError(
          handingOn
            ? "This machine holds no claim on that run to hand on."
            : "That run is too old to claim.",
          { taskId: input.taskId },
        );
      }
      return row.holder_environment_id;
    });

    // Gives up this machine's own claim, so a machine that reaches a quorum may take it.
    const releaseOccurrence = (taskId: ScheduledTaskId, occurrence: string) =>
      sql`
        DELETE FROM scheduled_task_occurrence_claims
        WHERE task_id = ${taskId} AND occurrence_at = ${iso(DateTime.makeUnsafe(Date.parse(occurrence)))}
          AND holder_environment_id = ${hereEnvironmentId}
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not release the scheduled task run.", { taskId, cause }),
        ),
      );

    // Claims an occurrence on this machine's copy and the members', taking it from `replaces` only
    // once that machine's own copy agreed. `holder` is this machine only with a quorum of copies;
    // otherwise the machine to watch, or null when it saw none. Without a quorum it hands what it
    // took to a holder ahead of it, never behind, so two machines never hand to each other.
    const claimOneMachineOccurrence = Effect.fn("ScheduledTaskService.claimOneMachineOccurrence")(
      function* (
        taskId: ScheduledTaskId,
        occurrence: string,
        plan: OneMachinePlan,
        replaces: EnvironmentId | null,
      ) {
        const here = hereEnvironmentId;
        const unchecked: Array<ScheduledTaskOneMachineDecision["unchecked"][number]> = [];
        const held = new Set<EnvironmentId>();
        const others: Array<EnvironmentId> = [];
        if (replaces !== null) {
          const consent = yield* peerCheck.claim({
            taskId,
            occurrence,
            holder: here,
            replaces,
            peers: [replaces],
          });
          unchecked.push(...consent.unchecked);
          const agreed = consent.answered[0]?.holder;
          if (agreed !== here) return { holder: agreed ?? replaces, unchecked };
          held.add(replaces);
        }
        const local = yield* claimOccurrence({
          taskId,
          occurrence,
          holder: here,
          replaces,
          by: here,
        });
        if (local === here) held.add(here);
        else others.push(local);
        const answer = yield* peerCheck.claim({
          taskId,
          occurrence,
          holder: here,
          replaces,
          peers: plan.members.filter((id) => id !== here && id !== replaces),
        });
        unchecked.push(...answer.unchecked);
        for (const peer of answer.answered) {
          if (peer.holder === here) held.add(peer.environmentId);
          else others.push(peer.holder);
        }
        if (holdsQuorum(plan.members, plan.witness, held)) return { holder: here, unchecked };
        const placeOf = (id: EnvironmentId) => {
          const index = plan.order.indexOf(id);
          return index === -1 ? plan.order.length : index;
        };
        const holder = others.toSorted((a, b) => placeOf(a) - placeOf(b))[0];
        if (holder === undefined) {
          yield* releaseOccurrence(taskId, occurrence);
          return { holder: null, unchecked };
        }
        if (placeOf(holder) < plan.rank) {
          if (held.has(here)) {
            yield* claimOccurrence({ taskId, occurrence, holder, replaces: here, by: here });
          }
          const gaveTo = [...held].filter((id) => id !== here);
          if (gaveTo.length > 0) {
            yield* peerCheck.claim({ taskId, occurrence, holder, replaces: here, peers: gaveTo });
          }
        }
        return { holder, unchecked };
      },
    );

    // One occurrence of a task that runs on one machine: wait for this machine's turn, then claim
    // it unless a machine ahead already has it. A machine runs it only with a quorum of the
    // members' claim copies, so machines that can't reach each other never both run it.
    const settleOneMachineOccurrence = Effect.fn("ScheduledTaskService.settleOneMachineOccurrence")(
      function* (
        task: ScheduledTask,
        sharing: ScheduledTaskSharing,
        now: DateTime.DateTime,
        catchUp: boolean,
      ) {
        const nowMs = DateTime.toEpochMillis(now);
        const dueMs = Date.parse(task.nextRunAt!);
        const deferral = (yield* Ref.get(oneMachineDeferrals)).get(task.id);
        const resumed = deferral !== undefined && deferral.deferredTo === task.nextRunAt;
        const catchingUp = resumed ? deferral.catchUp : catchUp;
        const windowMs = oneMachineWindowMs(task.schedule);
        const graceMs = Math.min(ONE_MACHINE_GRACE_CAP_MS, windowMs / 2);
        const plan = yield* oneMachinePlan(sharing);
        const shared = { ...task, shared: sharing };
        const occurrenceDueMs = resumed
          ? deferral.occurrenceDueMs
          : oneMachineOccurrenceMs(shared, DateTime.subtract(now, { milliseconds: nowMs - dueMs }));
        // Come back to this occurrence at `atMs` and ask again.
        const deferTo = Effect.fnUntraced(function* (
          atMs: number,
          watching: OneMachineWatch | null,
          decision: ScheduledTaskOneMachineDecision | null,
        ) {
          const deferredTo = iso(DateTime.makeUnsafe(atMs));
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const moved = yield* sql`
                  UPDATE scheduled_tasks SET next_run_at = ${deferredTo}, updated_at = ${iso(now)}
                  WHERE task_id = ${task.id} AND next_run_at = ${task.nextRunAt}
                  RETURNING task_id
                `;
                // An update's hold on this occurrence waits its turn with it.
                if (moved.length > 0) {
                  yield* sql`
                    UPDATE scheduled_task_drain_holds SET next_run_at = ${deferredTo}
                    WHERE task_id = ${task.id} AND next_run_at = ${task.nextRunAt}
                  `;
                }
                if (decision !== null) yield* recordOneMachineDecision(task.id, decision);
              }),
            )
            .pipe(
              Effect.mapError((cause) =>
                taskError("Could not defer the schedule task run.", { taskId: task.id, cause }),
              ),
            );
          yield* Ref.update(oneMachineDeferrals, (current) =>
            new Map(current).set(task.id, {
              occurrenceDueMs,
              deferredTo,
              catchUp: catchingUp,
              watching,
            }),
          );
          yield* journal.record({ taskId: task.id, milestone: "deferred", detail: deferredTo });
          yield* notifyChanged;
        });
        const waitRank = resumed ? 0 : yield* oneMachineWaitRank(plan);
        if (waitRank > 0) {
          yield* stopStalledRunsHere(task);
          // Machines ahead may be catching up too, so a catch-up waits its turn from now.
          return yield* deferTo((catchUp ? nowMs : dueMs) + waitRank * graceMs, null, null);
        }
        // In the local zone of `now`, so a fixed time's next run keeps its local hour.
        const occurrenceDue = DateTime.subtract(now, { milliseconds: nowMs - occurrenceDueMs });
        const occurrence = iso(occurrenceDue);
        // How claims and peers name it.
        const slot = occurrenceSlot(task.schedule, occurrenceDue);
        const following = nextRunAt(shared, occurrenceDue);
        // Watching a run ends when the next occurrence is due, which is judged on its own.
        const watchUntilMs =
          following === null ? occurrenceDueMs + ONE_MACHINE_WINDOW_CAP_MS : Date.parse(following);
        const watched = resumed ? deferral.watching : null;
        yield* Ref.update(oneMachineDeferrals, (current) => {
          const next = new Map(current);
          next.delete(task.id);
          return next;
        });
        // `ranOn` null: no other machine confirmed the occurrence was free, so it went to none.
        // With `decision.otherVersion`, `ranOn` follows another claim protocol.
        const skipOccurrence = Effect.fnUntraced(function* (
          ranOn: EnvironmentId | null,
          next: string | null,
          decision: ScheduledTaskOneMachineDecision | null,
          noWork: SharedTaskPeerCheck.PeerCheckResult["noWork"] = null,
        ) {
          yield* sql
            .withTransaction(
              sql`
                UPDATE scheduled_tasks SET next_run_at = ${next}, updated_at = ${iso(now)}
                WHERE task_id = ${task.id} AND next_run_at = ${task.nextRunAt}
              `.pipe(
                Effect.andThen(
                  decision === null ? Effect.void : recordOneMachineDecision(task.id, decision),
                ),
              ),
            )
            .pipe(
              Effect.mapError((cause) =>
                taskError("Could not skip the schedule task run.", { taskId: task.id, cause }),
              ),
            );
          const skipReason =
            decision?.otherVersion === true
              ? "other_version"
              : ranOn === null
                ? "unconfirmed"
                : "ran_elsewhere";
          yield* skipReason === "other_version"
            ? Effect.logWarning(
                "Skipping a one-machine task run: a machine that may run it follows another claim protocol",
                { taskId: task.id, environmentId: ranOn },
              )
            : ranOn === null
              ? Effect.logWarning(
                  "Skipping a one-machine task run no other machine confirmed was free",
                  { taskId: task.id },
                )
              : Effect.logInfo("Skipping a one-machine task run another machine has", {
                  taskId: task.id,
                  ranOn,
                });
          yield* insertRunRecord({
            id: `${task.id}:${occurrence}:skipped`,
            taskId: task.id,
            trigger: catchingUp ? "catch_up" : "scheduled",
            scheduledFor: occurrence,
            startedAt: iso(now),
            completedAt: iso(now),
            outcome: "skipped",
            skipReason,
            ...(ranOn === null ? {} : { ranOn }),
            failover: null,
            // That machine's own check found no work, so the occurrence ran nowhere.
            ...(noWork === null
              ? {}
              : {
                  check: {
                    outcome: "skip",
                    failure: null,
                    exitCode: null,
                    detail: noWork.reason,
                  },
                }),
          });
          yield* notifyChanged;
        });
        // Still going when the next one is due: leave it to that machine and judge the next one now.
        if (watched !== null && nowMs >= watchUntilMs) {
          return yield* skipOccurrence(watched.environmentId, following, null);
        }
        const next =
          following !== null && Date.parse(following) <= nowMs ? nextRunAt(shared, now) : following;
        const logUnchecked = (unchecked: ScheduledTaskOneMachineDecision["unchecked"]) =>
          Effect.forEach(
            unchecked,
            (peer) =>
              Effect.logWarning("Could not ask a machine about a one-machine task", {
                taskId: task.id,
                environmentId: peer.environmentId,
                reason: peer.reason,
              }),
            { discard: true },
          );
        const watch = (holder: OneMachineWatch, decision: ScheduledTaskOneMachineDecision) =>
          deferTo(Math.min(nowMs + graceMs, watchUntilMs), holder, decision);
        // Claims the occurrence, taking it from `replaces`, and runs it only when this machine may.
        const takeOccurrence = Effect.fnUntraced(function* (
          replaces: EnvironmentId | null,
          liveRunsElsewhere: SharedTaskPeerCheck.PeerCheckResult["liveRunsElsewhere"],
        ) {
          const fire = { scheduledFor: occurrence, catchUp: catchingUp, oneMachineSlot: slot };
          // A held machine neither claims nor skips it, so a machine the pause left running may.
          if (yield* isFleetHeld) return;
          // The limit counts the task's runs that still work on every machine.
          // With its sharing, so the skip lands on the slot every copy runs.
          if (yield* skippedAtLiveRunLimit(shared, fire, liveRunsElsewhere)) return;
          // A machine that could not start it claims nothing, so the next machine may run it. A
          // task's check needs no model, so usage holds back only a task without one here.
          if (yield* skippedForMemory(task, fire)) return;
          if (yield* skippedForUsage(task, fire)) return;
          // With its sharing, so a deferral lands on the aligned slot every copy runs.
          if (yield* skippedForRepoCapacity(shared, fire)) return;
          const claim = yield* claimOneMachineOccurrence(task.id, slot, plan, replaces);
          yield* logUnchecked(claim.unchecked);
          if (claim.holder !== null && claim.holder !== hereEnvironmentId) {
            // A machine already judged ended needs no second wait for the machines before this one.
            return yield* watch(
              { environmentId: claim.holder, ended: claim.holder === replaces },
              { at: iso(now), ranOn: claim.holder, unchecked: claim.unchecked },
            );
          }
          const decision: ScheduledTaskOneMachineDecision = {
            at: iso(now),
            ranOn: null,
            unchecked: claim.unchecked,
          };
          if (claim.holder === null) {
            return yield* skipOccurrence(null, next, { ...decision, unconfirmed: true });
          }
          yield* recordOneMachineDecision(task.id, decision).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not record the one-machine decision", {
                taskId: task.id,
                cause,
              }),
            ),
          );
          return yield* startScheduledRun(shared, fire, { repoCapacityPrechecked: true });
        });
        // Every machine, also while watching one, since any of them may hold a run outside the
        // claims, such as one on an older version.
        const answer = yield* peerCheck.check({
          taskId: task.id,
          peers: plan.order.filter((id) => id !== hereEnvironmentId),
          since: iso(DateTime.makeUnsafe(occurrenceDueMs - windowMs)),
          occurrence: slot,
        });
        yield* logUnchecked(answer.unchecked);
        const decision = {
          at: iso(now),
          ranOn: answer.ranOn ?? watched?.environmentId ?? null,
          unchecked: answer.unchecked,
        };
        if (answer.ranOn !== null) {
          // A run still going may yet fail or stop, so keep asking until it ends.
          return answer.working
            ? yield* watch({ environmentId: answer.ranOn, ended: false }, decision)
            : yield* skipOccurrence(answer.ranOn, next, decision, answer.noWork);
        }
        // Silence is not an ended run: a busy machine misses calls, and taking over then runs
        // the occurrence twice.
        if (
          watched !== null &&
          answer.unchecked.some((peer) => peer.environmentId === watched.environmentId)
        ) {
          return yield* watch(watched, decision);
        }
        // A machine on another claim protocol may decide the occurrence is its own whatever this
        // one does, and an older one runs it outside the claims, so it is left to that machine.
        const otherVersion = plan.order.find((id) => answer.otherVersion.includes(id));
        if (otherVersion !== undefined) {
          return yield* skipOccurrence(otherVersion, next, {
            ...decision,
            ranOn: otherVersion,
            otherVersion: true,
          });
        }
        if (watched === null) return yield* takeOccurrence(null, answer.liveRunsElsewhere);
        // The machines between the one whose run ended and this one were watching it too. The
        // nearest takes over at once; each one after it waits its place and asks again, still
        // giving the occurrence up when the next one is due.
        if (!watched.ended) {
          const watchedAt = plan.order.indexOf(watched.environmentId);
          const between = plan.rank - watchedAt - 1;
          if (watchedAt !== -1 && between > 0) {
            return yield* deferTo(
              Math.min(nowMs + between * graceMs, watchUntilMs),
              { ...watched, ended: true },
              decision,
            );
          }
        }
        return yield* takeOccurrence(watched.environmentId, answer.liveRunsElsewhere);
      },
    );

    // Due rows come without sharing, so look it up only for tasks that are shared to run on one machine.
    const runDueOccurrence = Effect.fn("ScheduledTaskService.runDueOccurrence")(function* (
      task: DueTask & { readonly oneMachine: boolean },
      now: DateTime.DateTime,
      catchUp = false,
    ) {
      const sharing = task.oneMachine ? (yield* findTask(task.id))?.shared : null;
      if (sharing != null) return yield* settleOneMachineOccurrence(task, sharing, now, catchUp);
      const fire = {
        scheduledFor: task.nextRunAt,
        catchUp,
        ...(task.schedule.type === "fixed_time" && task.nextRunAt !== null
          ? {
              localFixedTime: {
                incarnation: task.incarnation,
                origin: fixedTimeOrigin(task),
                dispatchAt: currentUsageHold(task)?.dispatchAt ?? task.nextRunAt,
              },
            }
          : {}),
      };
      if (yield* skippedAtLiveRunLimit(task, fire, [])) return;
      if (yield* skippedForMemory(task, fire)) return;
      if (yield* skippedForUsage(task, fire)) return;
      return yield* startScheduledRun(task, fire);
    });

    // A fixed-time run the server reached too late, because the app was off or the machine asleep.
    const settleMissedRun = Effect.fn("ScheduledTaskService.settleMissedRun")(function* (
      task: DueTask & { readonly oneMachine: boolean },
      now: DateTime.DateTime,
    ) {
      // Due rows come without the choice; a missed run is rare enough to look it up.
      const [stored] = yield* sql<{ readonly enabled: number }>`
        SELECT enabled FROM scheduled_task_catch_up WHERE task_id = ${task.id}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) =>
          taskError("Could not read the task's catch-up choice.", { taskId: task.id, cause }),
        ),
      );
      const catchUp =
        stored === undefined ? defaultCatchUpMissedRun(task.schedule) : stored.enabled === 1;
      const [held] = yield* sql<{ readonly held_at: string }>`
        SELECT held_at FROM scheduled_task_drain_holds
        WHERE task_id = ${task.id} AND next_run_at = ${task.nextRunAt}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) =>
          taskError("Could not read the task's update hold.", { taskId: task.id, cause }),
        ),
      );
      const missed = latestMissedFixedTimeRun(task.schedule, now);
      const origin = task.oneMachine ? null : fixedTimeOrigin(task);
      // A slot already past when the retry became eligible cannot supersede its admitted occurrence.
      if (
        catchUp &&
        task.usageHold !== null &&
        origin &&
        missed &&
        task.nextRunAt !== null &&
        Date.parse(task.nextRunAt) >= DateTime.toEpochMillis(missed.at)
      ) {
        const next = nextScheduledRunAt(task.schedule, now);
        const nowMs = DateTime.toEpochMillis(now);
        if (next && nowMs - Date.parse(origin.at) >= DateTime.toEpochMillis(next) - nowMs)
          return yield* rescheduleMissedRun(task, now, origin.at, "next_run_sooner", {
            catchUp: stored?.enabled ?? null,
            heldAt: held?.held_at ?? null,
          });
        return yield* runDueOccurrence(task, now, true);
      }
      const missedAt = missed === null ? task.nextRunAt : iso(missed.at);
      // An update held it, not the app being off, so the task's catch-up choice does not apply. It
      // still gives way to a nearer next time, and to a later time that passed too, the next day's
      // time a one-machine turn carried the hold to included.
      const heldByUpdate =
        held !== undefined &&
        task.nextRunAt !== null &&
        missed !== null &&
        DateTime.toEpochMillis(missed.at) <= Date.parse(held.held_at);
      if (heldByUpdate) {
        if (!missed.catchUp) {
          return yield* rescheduleMissedRun(task, now, missedAt, "next_run_sooner", {
            catchUp: stored?.enabled ?? null,
            heldAt: held.held_at,
          });
        }
        // next_run_at is its time, or the later time a one-machine turn asks about it at.
        if (DateTime.toEpochMillis(missed.at) <= Date.parse(task.nextRunAt)) {
          return yield* runDueOccurrence(task, now, true);
        }
      } else {
        const deferral = (yield* Ref.get(oneMachineDeferrals)).get(task.id);
        // A one-machine run that waited its turn and was then reached late keeps its occurrence.
        if (catchUp && deferral !== undefined && deferral.deferredTo === task.nextRunAt) {
          return yield* runDueOccurrence(task, now, deferral.catchUp);
        }
        if (!catchUp || missed === null || !missed.catchUp) {
          return yield* rescheduleMissedRun(
            task,
            now,
            missedAt,
            catchUp ? "next_run_sooner" : "missed",
            { catchUp: stored?.enabled ?? null, heldAt: held?.held_at ?? null },
            "Missed a scheduled run because the server was not running at that time.",
          );
        }
      }
      // Repointing history to a local clock time cannot prove an older off-schedule cursor.
      // Persist that distinction in the same write, including when startup cuts admission.
      const newer =
        missedAt !== null &&
        task.nextRunAt !== null &&
        Date.parse(missedAt) > Date.parse(origin?.at ?? task.nextRunAt);
      const caughtOrigin =
        !task.oneMachine && newer
          ? fixedTimeOrigin({ ...task, nextRunAt: missedAt, usageHold: null })
          : origin?.at === missedAt
            ? origin
            : null;
      const usageHold =
        task.oneMachine || missedAt === null
          ? null
          : encodeUsageHold({
              until: missedAt,
              heldOccurrence: caughtOrigin,
              dispatchAt: newer
                ? missedAt
                : (currentUsageHold(task)?.dispatchAt ?? task.nextRunAt ?? missedAt),
            });
      const pointed = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const moved = yield* sql`
              UPDATE scheduled_tasks SET next_run_at = ${missedAt}, updated_at = ${iso(now)}, usage_hold_json = ${usageHold}
              WHERE ${occurrenceUnmoved(task)} AND COALESCE(incarnation_id, created_at) = ${task.incarnation}
                AND updated_at = ${task.updatedAt}
              RETURNING task_id
            `;
            if (heldByUpdate && moved.length > 0) {
              yield* sql`
                UPDATE scheduled_task_drain_holds SET next_run_at = ${missedAt}
                WHERE task_id = ${task.id} AND next_run_at = ${task.nextRunAt}
              `;
            }
            return moved.length > 0;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not catch up the missed schedule task run.", {
              taskId: task.id,
              cause,
            }),
          ),
        );
      if (!pointed) return;
      yield* Effect.logInfo("Catching up a missed schedule task run", {
        taskId: task.id,
        missedRunAt: missedAt,
      });
      yield* runDueOccurrence({ ...task, nextRunAt: missedAt, usageHold }, now, true);
    });

    const runDueTasks = Effect.fn("ScheduledTaskService.runDueTasks", { attributes: routineSpan })(
      function* () {
        if ((yield* Ref.get(launchesHeld)) || (yield* isFleetHeld)) return;
        const now = yield* localNow;
        const nowMs = DateTime.toEpochMillis(now);
        if (yield* dueTasks.isIdle(nowMs)) return;
        const readVersion = yield* dueTasks.version;
        const [next] = yield* sql<{ next_run_at: string | null }>`
        SELECT MIN(next_run_at) AS next_run_at FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'
      `.pipe(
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
        const tasks = yield* listDueTasks(now).pipe(
          Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
        );
        // An automatic update is draining the running turns; due starts follow the install.
        if (yield* isUpdateDraining()) return yield* holdForUpdate(tasks, now);
        // A task whose check or background run is going has this occurrence in hand already.
        const checking = yield* Ref.get(runChecks);
        const inBackground = yield* Ref.get(backgroundRuns);
        const due = tasks.flatMap((task) =>
          task.nextRunAt === null || checking.has(task.id) || inBackground.has(task.id)
            ? []
            : [{ task, dueAt: DateTime.makeUnsafe(task.nextRunAt) }],
        );
        yield* Effect.forEach(
          due,
          ({ task, dueAt }) =>
            Effect.gen(function* () {
              const [context] = yield* sql<{ one_machine: number; legacy_reset: number | null }>`
              SELECT EXISTS(SELECT 1 FROM scheduled_task_shared
                WHERE task_id = ${task.id} AND run_on = 'one') AS one_machine,
                CASE WHEN ${task.schedule.type === "fixed_time" && task.usageHold === null ? 1 : 0} THEN (
                  SELECT skip_reason = 'usage_limited' AND CASE WHEN json_valid(usage_limit_json)
                    THEN json_extract(usage_limit_json, '$.until') = ${task.nextRunAt} END
                  FROM scheduled_task_runs WHERE task_id = ${task.id}
                    AND started_at >= ${task.createdAt}
                  ORDER BY started_at DESC, rowid DESC LIMIT 1
                ) END AS legacy_reset
            `.pipe(NodeSqliteClient.readOnly);
              const dueTask = {
                ...task,
                oneMachine: context?.one_machine === 1,
                usageHold:
                  context?.legacy_reset === 1 && task.nextRunAt !== null
                    ? encodeUsageHold({ until: task.nextRunAt, heldOccurrence: null })
                    : task.usageHold,
              };
              const following =
                dueTask.usageHold !== null && !dueTask.oneMachine
                  ? nextScheduledRunAt(
                      task.schedule,
                      DateTime.setZone(dueAt, DateTime.zoneMakeLocal()),
                    )
                  : null;
              return isMissedFixedTimeRun(task.schedule, dueAt, now) ||
                (following !== null &&
                  DateTime.toEpochMillis(following) <= DateTime.toEpochMillis(now))
                ? yield* settleMissedRun(dueTask, now)
                : yield* runDueOccurrence(dueTask, now);
            }).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Scheduled task run failed", { taskId: task.id, cause }),
              ),
            ),
          { concurrency: 1, discard: true },
        );
      },
    );

    // Nothing runs before startup finishes, so a run record still running was cut off. A cut run
    // whose chat got its prompt goes on after the restart: it keeps its chat, so the chat counts
    // toward the live-run limit. A chat its launch made but never
    // prompted is deleted before the run settles as cut, unless the user wrote in it or moved it.
    yield* Effect.gen(function* () {
      const cut = yield* sql<{
        readonly run_id: string;
        readonly task_id: ScheduledTaskId;
        readonly thread_id: string | null;
        readonly chat_folder: string | null;
        readonly started_at: string;
      }>`
        SELECT run_id, task_id, thread_id, chat_folder, started_at
        FROM scheduled_task_runs WHERE outcome = 'running'
      `;
      const settled = yield* Effect.forEach(
        cut,
        (run) => {
          if (run.thread_id === null) return Effect.succeed({ run, chat: null });
          const threadId = ThreadId.make(run.thread_id);
          return Effect.gen(function* () {
            const shell = yield* threadManagement.getThreadShell(threadId);
            if (shell === null || shell.deletedAt !== null) return { run, chat: null };
            const prompt = yield* threadManagement.getThreadRecords(threadId, ["messages"], {
              messageIds: [promptMessageId(launchKey(run.run_id))],
            });
            if (prompt.messages.length > 0) return { run, chat: threadId };
            if (
              (yield* threadManagement.getMessageCount(threadId)) === 0 &&
              sameThreadFolder(shell.folder, run.chat_folder)
            ) {
              // A rejected command id is refused for good, so each startup tries under a new one.
              // A chat already deleted reads as deleted above and is never deleted again.
              const attempt = yield* random.uuidV4();
              yield* threadManagement.dispatch({
                type: "thread.delete",
                commandId: CommandId.make(
                  `scheduled-task-unprompted-chat:${run.run_id}:${attempt}`,
                ),
                threadId,
                onlyIfUnused: true,
              });
            }
            return { run, chat: null };
          }).pipe(
            // A chat it could not read or delete is not gone: the run keeps it, so it still counts
            // toward the live-run limit, and stays running for a later startup to settle.
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not settle the chat of an interrupted scheduled task run", {
                taskId: run.task_id,
                threadId,
                cause,
              }).pipe(Effect.as(null)),
            ),
          );
        },
        { concurrency: 4 },
      );
      const completedAt = iso(yield* localNow);
      yield* sql.withTransaction(
        Effect.forEach(
          settled,
          (entry) => {
            if (entry === null) return Effect.void;
            const { run, chat } = entry;
            return chat === null
              ? sql`
                  UPDATE scheduled_task_runs
                  SET outcome = 'failed', error = ${INTERRUPTED_BY_RESTART},
                      completed_at = ${completedAt}, thread_id = NULL
                  WHERE run_id = ${run.run_id} AND outcome = 'running'
                `
              : Effect.gen(function* () {
                  yield* recordRunThread(run.task_id, chat, run.started_at);
                  yield* sql`
                    UPDATE scheduled_task_runs SET outcome = 'succeeded', completed_at = ${completedAt}
                    WHERE run_id = ${run.run_id} AND outcome = 'running'
                  `;
                  // An earlier startup that could not read this chat settled the task as cut. While
                  // this run is still the task's latest, the task takes its outcome and chat.
                  const corrected = yield* sql`
                    UPDATE scheduled_tasks
                    SET last_run_status = 'succeeded', last_run_error = NULL,
                        updated_at = ${completedAt}
                    WHERE task_id = ${run.task_id} AND last_run_id = ${run.run_id}
                      AND last_run_status = 'failed' AND last_run_error = ${INTERRUPTED_BY_RESTART}
                    RETURNING task_id
                  `;
                  if (corrected.length > 0) {
                    yield* sql`
                      INSERT INTO scheduled_task_sidebar (task_id, last_run_thread_id)
                      VALUES (${run.task_id}, ${chat})
                      ON CONFLICT (task_id) DO UPDATE SET last_run_thread_id = excluded.last_run_thread_id
                    `;
                  }
                });
          },
          { discard: true },
        ),
      );
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not close interrupted schedule task run records", { cause }),
      ),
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
            // From the stored run, so a run kept by a startup that a restart then cut still counts,
            // as does the delivered run of an occurrence whose replay the restart cut.
            const kept =
              row.last_run_id == null
                ? null
                : yield* settledRunResult(ScheduledTaskId.make(row.task_id), row.last_run_id);
            const status = kept?.outcome ?? "failed";
            const error = kept === null ? INTERRUPTED_BY_RESTART : kept.error;
            const decoded = yield* Effect.result(decodeRow(row));
            if (Result.isSuccess(decoded)) {
              yield* sql`
                UPDATE scheduled_tasks
                SET last_run_status = ${status},
                    last_run_error = ${error},
                    next_run_at = ${nextRunAfterRun(decoded.success, now)},
                    updated_at = ${iso(now)},
                    run_count = run_count + CASE WHEN EXISTS (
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
              SET last_run_status = ${status},
                  last_run_error = ${error},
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

    yield* scheduler.register("scheduled-tasks", runDueTasks());

    // Older builds recorded the last folder assigned by the scheduler. Only that evidence
    // distinguishes auto-filing from a person choosing a folder with the same name as a task.
    const legacyFiling = yield* sql`
      SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'scheduled_task_threads'
    `;
    if (legacyFiling.length > 0) {
      const cursor = yield* Ref.make<number | null>(0);
      const lastSweep = yield* Ref.make<bigint | null>(null);
      const retryAfter = Duration.toNanosUnsafe(Duration.minutes(15));
      yield* scheduler.register(
        "scheduled-task-chat-folders",
        Effect.gen(function* () {
          const after = yield* Ref.get(cursor);
          if (after === null) return;
          if (after === 0) {
            const finishedAt = yield* Ref.get(lastSweep);
            if (finishedAt !== null && (yield* Clock.monotonicTimeNanos) - finishedAt < retryAfter)
              return;
          }
          // Finish a bounded sweep before retrying failed rows, so a bad batch cannot block later chats.
          const rows = yield* sql<{
            rowid: number;
            task_id: string;
            thread_id: string;
            filed_folder: string;
          }>`
            SELECT rowid, task_id, thread_id, filed_folder FROM scheduled_task_threads
            WHERE rowid > ${after} AND detached = 0 AND filed_folder IS NOT NULL ORDER BY rowid LIMIT 100
          `;
          for (const row of rows) {
            const threadId = ThreadId.make(row.thread_id);
            yield* Effect.gen(function* () {
              const shell = yield* threadManagement.getThreadShell(threadId);
              if (shell?.deletedAt === null && sameThreadFolder(shell.folder, row.filed_folder)) {
                // Keep proof of the automatic filing until the chat settles or is moved.
                if (shell.settledOverride !== "settled") return;
                const uuid = yield* random.uuidV4();
                yield* threadManagement
                  .dispatch({
                    type: "thread.folder.set",
                    commandId: CommandId.make(`scheduled-task-unfile:${uuid}`),
                    threadId,
                    folder: null,
                    from: row.filed_folder,
                  })
                  .pipe(Effect.catchIf(Orchestrator.isStaleDispatchError, () => Effect.void));
              }
              yield* sql`
                UPDATE scheduled_task_threads SET detached = 1
                WHERE task_id = ${row.task_id} AND thread_id = ${threadId}
              `;
            }).pipe(
              Effect.catch((cause) =>
                Effect.logError("Could not retire a scheduled chat folder assignment", {
                  threadId,
                  cause,
                }),
              ),
            );
          }
          // Once a sweep finishes, revisit active or unavailable chats at most every 15 minutes.
          if (rows.length === 0 && after !== 0) {
            yield* Ref.set(lastSweep, yield* Clock.monotonicTimeNanos);
          }
          yield* Ref.set(cursor, rows.at(-1)?.rowid ?? (after === 0 ? null : 0));
        }),
      );
    }

    const readSharedDeletions = sql<SharedRevisionRow & { readonly task_id: string }>`
      SELECT task_id, revision_at, revision_environment_id
      FROM scheduled_task_shared_deletions ORDER BY task_id ASC
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) =>
        rows.map((row) => ({ id: ScheduledTaskId.make(row.task_id), revision: toRevision(row)! })),
      ),
    );

    const readMachineOrders = sql<MachineOrderRow>`
      SELECT project_json, order_json, witness_environment_id, revision_at, revision_environment_id
      FROM scheduled_task_project_machine_orders ORDER BY project_key ASC
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.flatMap((rows) =>
        Effect.forEach(rows, (row) => decodeMachineOrderRow(machineOrderFields(row))),
      ),
    );

    const list: ScheduledTaskService["Service"]["list"] = (options) =>
      Effect.all({
        tasks: listRows(options?.resolveModels),
        supportsDrainCapExemption: Effect.succeed(true),
        sharedDeletions: readSharedDeletions,
        peerLinks: peerCheck.linkStatus,
        projectMachineOrders: readMachineOrders,
        timeZone: Effect.sync(() => DateTime.zoneToString(DateTime.zoneMakeLocal())),
        fleetPausedSince: Ref.get(fleetHeldSince),
      }).pipe(Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })));

    // A one-minute check should read neither prompts nor run counts for unrelated tasks.
    const sharedActivity: ScheduledTaskService["Service"]["sharedActivity"] = Effect.fn(
      "ScheduledTaskService.sharedActivity",
    )(function* (id) {
      // Capture a running check first. Its skip is committed before the check leaves runChecks,
      // and the next interval starts when that skip finishes.
      const checkStartedAt = (yield* Ref.get(runChecks)).get(id)?.startedAt ?? null;
      const rows = yield* sql<{ lastRunAt: string | null; lastSkippedAt: string | null }>`
        SELECT t.last_run_at AS lastRunAt,
          (SELECT completed_at FROM scheduled_task_runs r
            WHERE r.task_id = t.task_id AND r.skip_reason = 'no_work'
            ORDER BY r.started_at DESC, r.run_id DESC LIMIT 1) AS lastSkippedAt
        FROM scheduled_tasks t JOIN scheduled_task_shared sh USING (task_id)
        WHERE t.task_id = ${id}
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not check shared task activity.", { taskId: id, cause }),
        ),
      );
      return { activity: rows[0] === undefined ? null : { ...rows[0], checkStartedAt } };
    });

    const sharedCopies: ScheduledTaskService["Service"]["sharedCopies"] = Effect.fn(
      "ScheduledTaskService.sharedCopies",
    )(
      function* (forEnvironmentId, { recordPuller, supportsDrainCapExemption }) {
        if (!(yield* serverSettings.getSettings).followSharedScheduledTasks) {
          return { tasks: [], deletions: [], projectMachineOrders: [] };
        }
        if (recordPuller && forEnvironmentId !== hereEnvironmentId) {
          const now = yield* DateTime.now;
          const pulledAt = DateTime.formatIso(now);
          yield* sql`
            INSERT INTO scheduled_task_shared_pullers (environment_id, pulled_at)
            VALUES (${forEnvironmentId}, ${pulledAt})
            ON CONFLICT (environment_id) DO UPDATE SET pulled_at = excluded.pulled_at
          `;
          yield* sql`
            DELETE FROM scheduled_task_shared_pullers
            WHERE pulled_at < ${sharedPullerCutoff(now)}
          `;
        }
        const rows = yield* selectAllRows();
        // Stored model, not the default shown here: the copy is this task's own definition.
        const tasks = yield* Effect.forEach(
          rows.filter((row) => row.shared_revision_at != null),
          (row) => decodeRow(row),
        );
        const copies = tasks.flatMap((task) =>
          task.shared == null ||
          task.schedule.type === "webhook" ||
          task.shared.excludedEnvironmentIds.includes(forEnvironmentId)
            ? []
            : [
                {
                  id: task.id,
                  title: task.title,
                  ...(task.description === undefined ? {} : { description: task.description }),
                  prompt: task.prompt,
                  enabled: task.enabled,
                  schedule: task.schedule,
                  workspaceStrategy: task.workspaceStrategy,
                  modelSelection: task.modelSelection,
                  ...(task.fallbackModelSelections === undefined
                    ? {}
                    : { fallbackModelSelections: task.fallbackModelSelections }),
                  followsDefaultModel: task.followsDefaultModel ?? false,
                  ...(task.catchUpMissedRun === undefined
                    ? {}
                    : { catchUpMissedRun: task.catchUpMissedRun }),
                  runCondition: task.runCondition ?? null,
                  promptFile: task.promptFile?.path ?? null,
                  ...(task.delegateProviders === undefined
                    ? {}
                    : { delegateProviders: task.delegateProviders }),
                  ...(task.maxLiveRuns === undefined ? {} : { maxLiveRuns: task.maxLiveRuns }),
                  ...scheduledTaskCapExemptionForPeer(task.capExemption, supportsDrainCapExemption),
                  ...(task.routingConstraints === undefined
                    ? {}
                    : { routingConstraints: task.routingConstraints }),
                  runtimeMode: task.runtimeMode,
                  interactionMode: task.interactionMode,
                  createdBy: task.createdBy,
                  creationSource: task.creationSource,
                  createdAt: task.createdAt,
                  shared: task.shared,
                  group: task.group ?? null,
                  pausedWithGroup: task.pausedWithGroup === true,
                  changedBy: task.changedBy ?? null,
                  ...(task.placement === undefined ? {} : { placement: task.placement }),
                },
              ],
        );
        const projectKeys = new Set(
          copies.map((copy) => scheduledTaskSharedProjectKey(copy.shared.project)),
        );
        return {
          tasks: copies,
          deletions: yield* readSharedDeletions,
          projectMachineOrders: (yield* readMachineOrders).filter((order) =>
            projectKeys.has(scheduledTaskSharedProjectKey(order.project)),
          ),
        };
      },
      Effect.mapError((cause) => taskError("Could not read the shared schedule tasks.", { cause })),
    );

    const knownMachineIds: ScheduledTaskService["Service"]["knownMachineIds"] = Effect.fn(
      "ScheduledTaskService.knownMachineIds",
    )(function* (projectId) {
      const repository = yield* sharedRepositoryOf(projectId);
      const known = yield* Effect.gen(function* () {
        // Every order this project answers to: its shares can be keyed by any of its remotes.
        const ordered = (yield* readMachineOrders)
          .filter(({ project }) =>
            repository === null
              ? project.type === "none"
              : project.type === "repository" &&
                repositoryMatchRank(project, repository.identity) !== -1,
          )
          .flatMap(({ order }) => order);
        const cutoff = sharedPullerCutoff(yield* DateTime.now);
        const pullers = yield* sql<{ readonly environment_id: string }>`
          SELECT environment_id FROM scheduled_task_shared_pullers
          WHERE pulled_at >= ${cutoff}
          ORDER BY environment_id ASC
        `.pipe(NodeSqliteClient.readOnly);
        return [...ordered, ...pullers.map((row) => EnvironmentId.make(row.environment_id))];
      }).pipe(
        Effect.mapError((cause) =>
          taskError("Could not read the machines shared tasks reach.", { cause }),
        ),
      );
      return [...new Set(known)].filter((id) => id !== hereEnvironmentId);
    });

    // Null for No project. Resolved fresh: a project's own identity is a cache that reads blank when
    // cold.
    const sharedRepositoryOf = Effect.fn("ScheduledTaskService.sharedRepositoryOf")(function* (
      projectId: ProjectId,
      taskId?: ScheduledTaskId,
    ) {
      if (yield* managedFolders.isScratchProject(projectId)) return null;
      const project = yield* projects.getById(projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.mapError((cause) =>
          taskError("Could not load the task's project.", { taskId, cause }),
        ),
      );
      const identity =
        project === undefined
          ? null
          : yield* repositoryIdentities.resolve(project.workspaceRoot).pipe(
              Effect.mapError((cause) =>
                taskError(`Could not read the task's project repository: ${cause.message}`, {
                  taskId,
                  cause,
                }),
              ),
            );
      if (project === undefined || identity === null) {
        return yield* taskError(
          "To share a task, pick No project or a project with a git remote, so each machine can find its copy.",
          { taskId },
        );
      }
      return { title: project.title, identity };
    });

    const sharedProjectOf = Effect.fn("ScheduledTaskService.sharedProjectOf")(function* (
      projectId: ProjectId,
      taskId?: ScheduledTaskId,
      current?: ScheduledTaskSharing["project"],
    ) {
      const repository = yield* sharedRepositoryOf(projectId, taskId);
      if (repository === null) {
        return { type: "none" } as const satisfies ScheduledTaskSharing["project"];
      }
      const { identity } = repository;
      // A key this checkout still answers to stays: the machine that wrote it may know only that
      // remote, as a clone of this fork's upstream does.
      if (current?.type === "repository" && repositoryMatchRank(current, identity) !== -1) {
        return current;
      }
      // Origin first, so a fork's copy on a machine without its upstream remote finds it too.
      return {
        type: "repository",
        canonicalKey: repositoryGroupingKeyOf(identity),
        title: repository.title,
      } as const satisfies ScheduledTaskSharing["project"];
    });

    const localProjectFor = Effect.fn("ScheduledTaskService.localProjectFor")(function* (
      project: ScheduledTaskSharing["project"],
      taskId: ScheduledTaskId,
    ) {
      if (project.type === "none") {
        const scratch = yield* managedFolders.ensureScratchProject.pipe(
          Effect.mapError((cause) =>
            taskError("Could not prepare the No project folder.", { taskId, cause }),
          ),
        );
        return scratch.projectId;
      }
      let matches: Array<{ readonly id: ProjectId; readonly title: string }> = [];
      let bestRank = Number.POSITIVE_INFINITY;
      let cursor: number | null = 0;
      while (cursor !== null) {
        const page: Effect.Success<ReturnType<typeof projects.listPage>> = yield* projects
          .listPage({ cursor, limit: 100 })
          .pipe(
            Effect.mapError((cause) =>
              taskError("Could not list this machine's projects.", { taskId, cause }),
            ),
          );
        for (const candidate of page.projects) {
          // A project whose repository Git did not give may be the match, so no answer is sure.
          const identity = yield* repositoryIdentities
            .resolve(candidate.workspaceRoot)
            .pipe(
              Effect.mapError((cause) =>
                taskError(
                  `Could not read the repository of project ${candidate.title} on this machine: ${cause.message}`,
                  { taskId, cause },
                ),
              ),
            );
          const rank = repositoryMatchRank(project, identity);
          if (rank === -1 || rank > bestRank) continue;
          if (rank < bestRank) matches = [];
          bestRank = rank;
          matches.push(candidate);
        }
        cursor = page.nextCursor;
      }
      if (matches.length === 1) return matches[0]!.id;
      return yield* taskError(
        matches.length === 0
          ? `No project on this machine has the repository ${project.title} (${project.canonicalKey}). Add it here, or leave this machine out of the task.`
          : `Several projects on this machine have the repository ${project.title} (${project.canonicalKey}): ${matches.map((match) => `${match.title} (${match.id})`).join(", ")}. Keep one, or leave this machine out of the task.`,
        { taskId },
      );
    });

    // Placement is this machine's own choice, so it never stamps a shared task's revision. The
    // callers bump the local revision, which open editors compare against.
    const writePlacement = (
      ids: ReadonlyArray<ScheduledTaskId>,
      placement: ScheduledTaskPlacement,
      now: DateTime.DateTime,
    ) =>
      sql<{ task_id: ScheduledTaskId }>`
        INSERT INTO scheduled_task_sidebar (task_id, placement, pinned_at)
        SELECT t.task_id, ${placement}, ${placement === "pinned" ? iso(now) : null}
        FROM scheduled_tasks t
        LEFT JOIN scheduled_task_sidebar s ON s.task_id = t.task_id
        WHERE t.task_id IN ${sql.in(ids)} AND COALESCE(s.placement, 'chat') != ${placement}
        ON CONFLICT (task_id) DO UPDATE SET
          placement = excluded.placement,
          pinned_at = excluded.pinned_at,
          pin_order_key = NULL,
          pin_ordered_at = NULL
        RETURNING task_id
      `;

    const hasTask = (id: ScheduledTaskId) =>
      sql`SELECT 1 AS found FROM scheduled_tasks WHERE task_id = ${id}`.pipe(
        Effect.map((rows) => rows.length > 0),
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

    const normalizeDescription = (description: ScheduledTask["description"], id: ScheduledTaskId) =>
      decodeDescription(description).pipe(
        Effect.mapError((cause) =>
          taskError(
            `Expected a nonblank description of at most ${MAX_SCHEDULED_TASK_DESCRIPTION_LENGTH} characters.`,
            { taskId: id, cause },
          ),
        ),
      );

    const upsert: ScheduledTaskService["Service"]["upsert"] = Effect.fn(
      "ScheduledTaskService.upsert",
    )(function* (input, by) {
      // A webhook task the policy blocks can still be edited while it is off.
      if (input.enabled && input.schedule.type === "webhook" && webhookPolicyBlock !== undefined) {
        return yield* taskError(
          webhookPolicyBlock,
          input.id === undefined ? {} : { taskId: input.id },
        );
      }
      if (input.runCondition != null) {
        const refusal =
          input.schedule.type === "webhook"
            ? "A webhook task runs on each request, so it can't have a check."
            : (RunConditionCheck.runConditionCommandProblem(input.runCondition.command) ??
              managedRuntimeModeDenial(managedPolicy.summary, "full-access"));
        if (refusal !== undefined) {
          return yield* taskError(refusal, input.id === undefined ? {} : { taskId: input.id });
        }
      }
      // A webhook task never runs a check, so saving one as webhook drops the stored one.
      const runCondition: ScheduledTaskRunCondition | null | undefined =
        input.schedule.type === "webhook"
          ? null
          : input.runCondition == null
            ? input.runCondition
            : {
                command: input.runCondition.command,
                timeoutSeconds:
                  input.runCondition.timeoutSeconds ?? DEFAULT_RUN_CONDITION_TIMEOUT_SECONDS,
              };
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
      const threadMode = resolveThreadMode(input, existingTask);
      const keptThreadId =
        input.threadId ?? (input.unbindThread === true ? null : (existingTask?.threadId ?? null));
      // A bound thread belongs to its project, so moving the task leaves it for a new one.
      const movedOffThread =
        existingTask !== null &&
        existingTask.projectId !== input.projectId &&
        keptThreadId === existingTask.threadId;
      const threadId = threadMode === "new_thread" || movedOffThread ? null : keptThreadId;
      const description = yield* normalizeDescription(input.description, id);
      // Omitted keeps the stored choice, so a client that predates sharing can re-save a task.
      const sharedExclusions =
        input.shared === undefined
          ? existingTask?.shared?.excludedEnvironmentIds
          : input.shared?.excludedEnvironmentIds;
      if (input.shared != null && !(yield* readSettings).followSharedScheduledTasks) {
        return yield* taskError(
          "This machine does not follow shared scheduled tasks. Turn on Follow shared scheduled tasks in Settings → Machines & access, or save it for this machine only.",
          { taskId: id },
        );
      }
      if (sharedExclusions !== undefined) {
        if (threadId !== null || threadMode !== "new_thread") {
          return yield* taskError(
            "A shared task starts a new thread on each machine, so it can't post to one thread.",
            { taskId: id },
          );
        }
        if (input.schedule.type === "webhook") {
          return yield* taskError(
            "A shared task can't use a webhook: each machine has its own webhook address.",
            { taskId: id },
          );
        }
      }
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
      const sharedProject =
        sharedExclusions === undefined
          ? null
          : yield* sharedProjectOf(
              input.projectId,
              id,
              existingTask?.projectId === input.projectId
                ? existingTask.shared?.project
                : undefined,
            );
      // Omitted keeps the stored choice.
      const sharedRunOn = input.shared?.runOn ?? existingTask?.shared?.runOn;
      const machineOrder =
        input.shared?.machineOrder === undefined
          ? undefined
          : [...new Set(input.shared.machineOrder)];
      // Omitted keeps the stored witness; null clears it.
      const witnessInput = input.shared?.witnessEnvironmentId;
      // The project a re-keyed share carries its machine order from.
      const carriedFrom =
        sharedProject !== null &&
        existingTask?.shared != null &&
        existingTask.projectId === input.projectId
          ? existingTask.shared.project
          : null;
      const savesMachineOrder =
        sharedProject !== null && (machineOrder !== undefined || witnessInput !== undefined);
      // The order and witness this save stores, and the machines that must confirm that witness.
      const resolveMachineOrder = Effect.fn("ScheduledTaskService.resolveMachineOrder")(function* (
        project: ScheduledTaskSharing["project"],
      ) {
        const stored = combineMachineOrders(
          yield* Effect.forEach([project, ...(carriedFrom === null ? [] : [carriedFrom])], (from) =>
            readMachineOrder(scheduledTaskSharedProjectKey(from)),
          ),
        );
        const order = machineOrder ?? stored.order;
        // A kept witness the new order leaves out goes with it.
        const witness =
          witnessInput === undefined
            ? scheduledTaskMachineOrderWitness({ order, witnessEnvironmentId: stored.witness })
            : witnessInput;
        if (witness !== null && !order.includes(witness)) return yield* witnessNotInOrder(id);
        return { order, witness, toConfirm: machinesToConfirm(order, witness, stored) };
      });
      // Asked before the transaction, which can't wait on the network, and checked again in it.
      const confirmedForWitness = new Set<EnvironmentId>();
      if (savesMachineOrder && sharedProject !== null) {
        const { toConfirm } = yield* resolveMachineOrder(sharedProject).pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not read the machine order.", { taskId: id, cause }),
          ),
        );
        if (toConfirm.length > 0) {
          const unconfirmed = yield* peerCheck.unconfirmedWitnessSupport({
            taskId: id,
            peers: toConfirm,
          });
          if (unconfirmed.length > 0) return yield* witnessUnconfirmed(id, unconfirmed);
          for (const machine of toConfirm) confirmedForWitness.add(machine);
        }
      }
      // Omitted keeps the stored file, so a client that predates prompt files can re-save a task.
      const promptFilePath =
        input.promptFile === undefined
          ? (existingTask?.promptFile?.path ?? null)
          : input.promptFile;
      if (promptFilePath !== null && input.schedule.type === "webhook") {
        return yield* taskError(
          "A webhook task fills its prompt from each request, so it can't read it from a file.",
          { taskId: id },
        );
      }
      // A new or moved file is read now, so a wrong path is refused here rather than at a run.
      const promptFileKept =
        existingTask?.promptFile != null &&
        existingTask.promptFile.path === promptFilePath &&
        existingTask.promptFile.lastRead !== null &&
        existingTask.projectId === input.projectId;
      const promptRead =
        promptFilePath === null || promptFileKept
          ? null
          : yield* readPromptFile(input.projectId, promptFilePath).pipe(
              Effect.mapError((error) => taskError(error.message, { taskId: id })),
            );
      const prompt =
        promptFilePath === null ? input.prompt : (promptRead?.text ?? existingTask?.prompt);
      if (prompt === undefined) {
        return yield* taskError("A task needs a prompt, or a prompt file to read it from.", {
          taskId: id,
        });
      }
      // Keep the existing next_run_at when the schedule itself is untouched:
      // editing a title or prompt must not postpone (or resurrect) a due
      // run — only schedule/enabled changes restart the clock.
      const schedule: ScheduledTask["schedule"] =
        input.schedule.type === "webhook"
          ? {
              type: "webhook",
              signature: storedWebhookSignature(input.schedule.signature),
              maxDeliveryAgeMinutes: input.schedule.maxDeliveryAgeMinutes ?? null,
              ...webhookDedupe(
                input.schedule.signature,
                input.schedule.dedupe ??
                  (existingTask?.schedule.type === "webhook"
                    ? existingTask.schedule.dedupe
                    : undefined),
              ),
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
              if (
                signature != null &&
                "scheme" in signature &&
                secret !== null &&
                standardWebhooksKey(secret) === null
              ) {
                return yield* taskError(
                  "A Standard Webhooks secret is `whsec_` followed by base64.",
                  { taskId: id },
                );
              }
              return { token, secret, secretChanged };
            })
          : { token: null, secret: null, secretChanged: true };
      // A folder that is not a Git repository, Scratch included, cannot hold a worktree.
      const workspaceStrategy: ScheduledTask["workspaceStrategy"] =
        input.workspaceStrategy.type === "worktree" &&
        ((yield* managedFolders.isScratchProject(input.projectId)) ||
          (yield* threadLaunch.isNonGitProject(input.projectId)))
          ? { type: "root" }
          : input.workspaceStrategy;
      const aligned =
        schedule.type === "interval" && sharedExclusions !== undefined && sharedRunOn === "one";
      const scheduleUnchanged =
        existingTask !== null &&
        existingTask.enabled === input.enabled &&
        isSameSchedule(existingTask.schedule, schedule) &&
        hasAlignedSlots(existingTask) === aligned;
      if (!scheduleUnchanged)
        yield* requireFutureOnce({ enabled: input.enabled, schedule }, now, id);
      const task: ScheduledTask = {
        id,
        title: input.title,
        ...(description === undefined ? {} : { description }),
        prompt,
        enabled: input.enabled,
        schedule,
        projectId: input.projectId,
        threadId,
        threadMode,
        workspaceStrategy,
        modelSelection: input.modelSelection,
        ...(input.fallbackModelSelections === undefined
          ? {}
          : { fallbackModelSelections: input.fallbackModelSelections }),
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        createdBy: existingTask?.createdBy ?? input.createdBy ?? "user",
        creationSource: input.creationSource ?? "web",
        createdAt: existingTask?.createdAt ?? iso(now),
        updatedAt: iso(now),
        nextRunAt: scheduleUnchanged
          ? existingTask.nextRunAt
          : nextRunAt(
              {
                enabled: input.enabled,
                schedule,
                createdAt: existingTask?.createdAt ?? iso(now),
                ...(aligned ? { shared: { runOn: "one" } as ScheduledTaskSharing } : {}),
              },
              now,
            ),
        lastRunAt: existingTask?.lastRunAt ?? null,
        lastRunStatus: existingTask?.lastRunStatus ?? "never",
        lastRunError: existingTask?.lastRunError ?? null,
        runCount: existingTask?.runCount ?? 0,
      };
      const placement =
        input.placement ??
        (existingTask === null
          ? (yield* serverSettings.getSettings.pipe(
              Effect.mapError((cause) =>
                taskError("Could not read schedule task settings.", { taskId: id, cause }),
              ),
            )).scheduledTaskDefaultPlacement
          : undefined);
      // Omitted keeps the stored choice, so a client that predates it can re-save a task.
      const followsDefaultModel =
        input.followsDefaultModel ?? existingTask?.followsDefaultModel ?? false;
      const written = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            // Checked in the transaction so a replay of a creation cannot undo a later change.
            const created = existingTask === null && !(yield* hasTask(id));
            // A task that is gone is left to the save, which reports it as not found.
            const stored = yield* storedRevision(id);
            if (stored !== null) {
              if (input.requireExisting === true && input.expectedRevision === undefined) {
                return yield* revisionRequired(id);
              }
              if (input.expectedRevision !== undefined && stored !== input.expectedRevision) {
                return yield* revisionConflict(id);
              }
            }
            const keptText = promptFileKept ? yield* storedPrompt(id) : undefined;
            yield* saveTask(
              keptText === undefined ? task : { ...task, prompt: keptText },
              input.requireExisting === true,
              scheduleUnchanged ? existingTask.schedule : null,
              threadId === null && input.unbindThread === true
                ? (existingTask?.threadId ?? null)
                : null,
              webhook,
            );
            if (placement !== undefined && (created || existingTask !== null)) {
              yield* writePlacement([id], placement, now);
            }
            yield* followsDefaultModel
              ? sql`INSERT INTO scheduled_task_default_model (task_id) VALUES (${id})
                    ON CONFLICT (task_id) DO NOTHING`
              : sql`DELETE FROM scheduled_task_default_model WHERE task_id = ${id}`;
            // Omitted keeps the stored choice, or for a new task its schedule's default.
            yield* writeCatchUp(id, input.catchUpMissedRun);
            yield* writeDelegateProviders(id, input.delegateProviders);
            yield* writeMaxLiveRuns(id, input.maxLiveRuns);
            yield* writeCapExemption(id, input.capExemption);
            yield* writeRoutingConstraints(id, input.routingConstraints);
            yield* writeRunCondition(id, runCondition);
            yield* writePromptFile(
              id,
              promptFilePath,
              promptRead === null ? "keep" : { ...promptRead, at: iso(now) },
            );
            // Turning a task on by saving it ends its group's hold on it.
            yield* writeGroup(id, input.group, input.enabled ? false : "keep");
            yield* writeChangedBy(id, { ...by, at: iso(now) });
            yield* bumpRevision(id);
            if (sharedExclusions !== undefined && sharedProject !== null) {
              yield* writeSharing(id, {
                revision: yield* stampRevision(id),
                project: sharedProject,
                excludedEnvironmentIds: sharedExclusions,
                ...(sharedRunOn === undefined ? {} : { runOn: sharedRunOn }),
              });
              if (savesMachineOrder) {
                const { order, witness, toConfirm } = yield* resolveMachineOrder(sharedProject);
                // An order that changed since the machines were asked names the ones it gained.
                const unconfirmed = toConfirm.filter(
                  (machine) => !confirmedForWitness.has(machine),
                );
                if (unconfirmed.length > 0) return yield* witnessUnconfirmed(id, unconfirmed);
                const key = scheduledTaskSharedProjectKey(sharedProject);
                // Clearing a witness where no order is stored yet would sync out an empty order
                // newer than one a peer holds.
                if (order.length > 0 || machineOrder !== undefined) {
                  yield* writeMachineOrder({
                    project: sharedProject,
                    order,
                    witnessEnvironmentId: witness,
                    revision: yield* stampOrderRevision(key),
                  });
                }
              } else if (carriedFrom !== null) {
                yield* carryMachineOrder(carriedFrom, sharedProject);
              }
            } else if ((yield* storedRevisions(id)).shared !== null) {
              yield* writeDeletion(id, yield* stampRevision(id));
            }
            // Read in the transaction: after the commit, another client's edit could have
            // advanced the revision, and a caller that rolls back by it would delete that edit.
            return yield* findTask(id);
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not save schedule task.", { taskId: id, cause }),
          ),
        );
      yield* notifyChanged;
      return { task: written ?? { ...task, followsDefaultModel } };
    });

    const applyShared: ScheduledTaskService["Service"]["applyShared"] = Effect.fn(
      "ScheduledTaskService.applyShared",
    )(function* (input) {
      // Return `stale` (a literal older clients already decode) so opted-out machines stay silent.
      if (!(yield* readSettings).followSharedScheduledTasks) {
        return { outcome: "stale" as const };
      }
      if (input.type === "projectMachineOrder") {
        const order = input.order;
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const key = scheduledTaskSharedProjectKey(order.project);
              const [stored] = yield* sql<SharedRevisionRow>`
                SELECT revision_at, revision_environment_id
                FROM scheduled_task_project_machine_orders
                WHERE project_key = ${key}`;
              const compare =
                stored === undefined
                  ? 1
                  : compareScheduledTaskSharedRevisions(order.revision, toRevision(stored)!);
              // A machine before witnesses passes the order on without one, so a copy at the same
              // revision fills in the witness the stored one was applied without.
              const witness = scheduledTaskMachineOrderWitness(order);
              if (compare === 0 && witness !== null) {
                const filled = yield* sql`
                  UPDATE scheduled_task_project_machine_orders
                  SET witness_environment_id = ${witness}
                  WHERE project_key = ${key} AND witness_environment_id IS NULL
                    AND EXISTS (SELECT 1 FROM json_each(order_json) WHERE value = ${witness})
                  RETURNING project_key
                `;
                return { outcome: filled.length > 0 ? ("applied" as const) : ("stale" as const) };
              }
              if (compare <= 0) return { outcome: "stale" as const };
              yield* writeMachineOrder(order);
              return { outcome: "applied" as const };
            }),
          )
          .pipe(
            Effect.mapError((cause) => taskError("Could not apply the machine order.", { cause })),
            Effect.tap((result) => (result.outcome === "applied" ? notifyChanged : Effect.void)),
          );
      }
      const id = input.type === "upsert" ? input.task.id : input.deletion.id;
      const incoming =
        input.type === "upsert" ? input.task.shared.revision : input.deletion.revision;
      const description = yield* normalizeDescription(
        input.type === "upsert" ? input.task.description : undefined,
        id,
      );
      const toTaskError = (cause: unknown) =>
        isScheduledTaskError(cause)
          ? cause
          : taskError("Could not apply the shared schedule task.", { taskId: id, cause });

      // Read again inside the transaction that writes, so concurrent applies settle on one winner.
      const classify = Effect.gen(function* () {
        const stored = yield* storedRevisions(id);
        const exists =
          (yield* sql`SELECT 1 AS found FROM scheduled_tasks WHERE task_id = ${id}`).length > 0;
        if (exists && stored.shared === null) return "local" as const;
        const current = [stored.shared, stored.deletion].reduce<ScheduledTaskSharedRevision | null>(
          (latest, revision) =>
            revision !== null &&
            (latest === null || compareScheduledTaskSharedRevisions(revision, latest) > 0)
              ? revision
              : latest,
          null,
        );
        if (current === null) return "open" as const;
        const order = compareScheduledTaskSharedRevisions(incoming, current);
        return order > 0
          ? ("open" as const)
          : order === 0 && current === stored.shared
            ? ("same" as const)
            : ("stale" as const);
      });
      // An app that predates a field sends copies without it, so a copy at the same revision
      // fills in what the stored one was applied without.
      const completeSameRevision = (
        taskId: ScheduledTaskId,
        task: Extract<typeof input, { readonly type: "upsert" }>["task"],
      ) =>
        sql.withTransaction(
          Effect.gen(function* () {
            if ((yield* classify) !== "same") return { outcome: "stale" as const };
            const [condition] = yield* sql<RunConditionRow>`
              SELECT command, timeout_seconds FROM scheduled_task_run_conditions
              WHERE task_id = ${taskId}`;
            const [catchUp] = yield* sql<{ readonly enabled: number }>`
              SELECT enabled FROM scheduled_task_catch_up WHERE task_id = ${taskId}`;
            const [promptFile] = yield* sql<{ readonly path: string }>`
              SELECT path FROM scheduled_task_prompt_files WHERE task_id = ${taskId}`;
            const [delegates] = yield* sql<{ readonly providers_json: string }>`
              SELECT providers_json FROM scheduled_task_delegate_providers WHERE task_id = ${taskId}`;
            const fallbacks =
              task.fallbackModelSelections === undefined
                ? null
                : encodeFallbackModelSelectionsJson(task.fallbackModelSelections);
            const filledFallbacks =
              fallbacks === null
                ? []
                : yield* sql`
              UPDATE scheduled_tasks SET fallback_model_selections_json = ${fallbacks}
              WHERE task_id = ${taskId} AND fallback_model_selections_json IS NULL
              RETURNING task_id
            `;
            const descriptionJson =
              description === undefined ? null : encodeDescriptionJson(description);
            const filledDescription =
              descriptionJson === null
                ? []
                : yield* sql`
                  UPDATE scheduled_tasks SET description_json = ${descriptionJson}
                  WHERE task_id = ${taskId} AND description_json IS NOT ${descriptionJson}
                  RETURNING task_id
                `;
            const liveRunLimitDiffers =
              task.maxLiveRuns !== undefined &&
              task.maxLiveRuns !== (yield* liveRunLimitOf(taskId));
            const localCapExemption = yield* capExemptionOf(taskId);
            // An older machine may echo a copy after dropping the drain exemption for this revision.
            const capExemptionDiffers =
              task.capExemption !== undefined &&
              task.capExemption !== localCapExemption &&
              localCapExemption !== "drain";
            const routingConstraintsDiffers =
              task.routingConstraints !== undefined &&
              (task.routingConstraints === null || !hasRoutingConstraints(task.routingConstraints)
                ? null
                : encodeRoutingConstraintsJson(task.routingConstraints)) !==
                (yield* routingConstraintsJsonOf(taskId));
            const [changedBy] = yield* sql<{ readonly changed_by_json: string }>`
              SELECT changed_by_json FROM scheduled_task_changed_by WHERE task_id = ${taskId}`;
            // One revision has one author, so only a copy that lacked it can be filled in.
            const changedByMissing = task.changedBy != null && changedBy === undefined;
            const delegatesDiffer =
              task.delegateProviders !== undefined &&
              (task.delegateProviders.length === 0
                ? delegates !== undefined
                : encodeDelegateProvidersJson(task.delegateProviders) !==
                  delegates?.providers_json);
            const promptFileDiffers =
              task.promptFile !== undefined && task.promptFile !== (promptFile?.path ?? null);
            const conditionDiffers =
              task.runCondition !== undefined &&
              (task.runCondition === null
                ? condition !== undefined
                : condition?.command !== task.runCondition.command ||
                  condition.timeout_seconds !== task.runCondition.timeoutSeconds);
            const catchUpDiffers =
              task.catchUpMissedRun !== undefined &&
              task.catchUpMissedRun !==
                (catchUp === undefined
                  ? defaultCatchUpMissedRun(task.schedule)
                  : catchUp.enabled === 1);
            if (
              !conditionDiffers &&
              !catchUpDiffers &&
              !promptFileDiffers &&
              !delegatesDiffer &&
              !liveRunLimitDiffers &&
              !capExemptionDiffers &&
              !routingConstraintsDiffers &&
              !changedByMissing &&
              filledDescription.length === 0 &&
              filledFallbacks.length === 0
            ) {
              return { outcome: "stale" as const };
            }
            if (conditionDiffers) yield* writeRunCondition(taskId, task.runCondition);
            if (catchUpDiffers) yield* writeCatchUp(taskId, task.catchUpMissedRun);
            if (promptFileDiffers) yield* writePromptFile(taskId, task.promptFile ?? null, null);
            if (delegatesDiffer) yield* writeDelegateProviders(taskId, task.delegateProviders);
            if (liveRunLimitDiffers) yield* writeMaxLiveRuns(taskId, task.maxLiveRuns);
            if (capExemptionDiffers) yield* writeCapExemption(taskId, task.capExemption);
            if (routingConstraintsDiffers) {
              yield* writeRoutingConstraints(taskId, task.routingConstraints);
            }
            if (changedByMissing) yield* writeChangedBy(taskId, task.changedBy ?? null);
            yield* bumpRevision(taskId);
            return { outcome: "applied" as const };
          }),
        );
      const commit = <E>(
        write: Effect.Effect<void, E>,
        outcome: "applied" | "removed",
      ): Effect.Effect<ScheduledTaskApplySharedResult, ScheduledTaskError> =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              const state = yield* classify;
              if (state !== "open") return { outcome: state === "same" ? "stale" : state };
              yield* write;
              return { outcome };
            }),
          )
          .pipe(
            Effect.mapError(toTaskError),
            Effect.tap((result) =>
              result.outcome === "applied" || result.outcome === "removed"
                ? notifyChanged
                : Effect.void,
            ),
          );

      const early = yield* classify.pipe(Effect.mapError(toTaskError));
      if (early === "same" && input.type === "upsert") {
        return yield* completeSameRevision(id, input.task).pipe(
          Effect.mapError(toTaskError),
          Effect.tap((result) => (result.outcome === "applied" ? notifyChanged : Effect.void)),
        );
      }
      if (early !== "open") return { outcome: early === "same" ? "stale" : early };

      if (input.type === "delete") {
        return yield* commit(
          deleteLocalRows(id).pipe(Effect.andThen(writeDeletion(id, incoming))),
          "applied",
        );
      }
      const task = input.task;
      // A deletion row here would spread the removal to every other machine.
      if (task.shared.excludedEnvironmentIds.includes(hereEnvironmentId)) {
        return yield* commit(deleteLocalRows(id), "removed");
      }
      if (task.schedule.type === "webhook") {
        return yield* taskError(
          "A shared task can't use a webhook: each machine has its own webhook address.",
          { taskId: id },
        );
      }
      const modeDenial = task.enabled
        ? managedRuntimeModeDenial(managedPolicy.summary, task.runtimeMode)
        : undefined;
      if (modeDenial !== undefined) return yield* taskError(modeDenial, { taskId: id });

      const projectId = yield* localProjectFor(task.shared.project, id);
      const now = yield* localNow;
      const existingTask = yield* findTask(id);
      const schedule: ScheduledTask["schedule"] =
        task.schedule.type === "once"
          ? { type: "once", runAt: iso(DateTime.makeUnsafe(task.schedule.runAt)) }
          : task.schedule;
      const workspaceStrategy: ScheduledTask["workspaceStrategy"] =
        task.workspaceStrategy.type === "worktree" &&
        (yield* managedFolders.isScratchProject(projectId))
          ? { type: "root" }
          : task.workspaceStrategy;
      const scheduleUnchanged =
        existingTask !== null &&
        existingTask.enabled === task.enabled &&
        isSameSchedule(existingTask.schedule, schedule) &&
        hasAlignedSlots(existingTask) === hasAlignedSlots({ schedule, shared: task.shared });
      // A copy from a machine without prompt files leaves this machine's file in place.
      const promptFilePath =
        task.promptFile === undefined ? (existingTask?.promptFile?.path ?? null) : task.promptFile;
      // The stored text goes with this machine's last read of the same file, not the sender's.
      const keepsOwnRead =
        promptFilePath !== null &&
        existingTask?.promptFile != null &&
        existingTask.promptFile.path === promptFilePath &&
        existingTask.promptFile.lastRead !== null &&
        existingTask.projectId === projectId;
      const saved: ScheduledTask = {
        id,
        title: task.title,
        ...(description === undefined ? {} : { description }),
        prompt: task.prompt,
        enabled: task.enabled,
        schedule,
        projectId,
        threadId: null,
        workspaceStrategy,
        modelSelection: task.modelSelection,
        ...(task.fallbackModelSelections === undefined
          ? {}
          : { fallbackModelSelections: task.fallbackModelSelections }),
        runtimeMode: task.runtimeMode,
        interactionMode: task.interactionMode,
        createdBy: existingTask?.createdBy ?? task.createdBy,
        creationSource: task.creationSource,
        createdAt: existingTask?.createdAt ?? task.createdAt,
        updatedAt: iso(now),
        // A one-time run that has passed just has no next run: the other machine already took it.
        nextRunAt: scheduleUnchanged
          ? existingTask.nextRunAt
          : nextRunAt(
              {
                enabled: task.enabled,
                schedule,
                createdAt: existingTask?.createdAt ?? task.createdAt,
                shared: task.shared,
              },
              now,
            ),
        lastRunAt: existingTask?.lastRunAt ?? null,
        lastRunStatus: existingTask?.lastRunStatus ?? "never",
        lastRunError: existingTask?.lastRunError ?? null,
        runCount: existingTask?.runCount ?? 0,
      };
      const placement =
        existingTask !== null
          ? undefined
          : (task.placement ??
            (yield* serverSettings.getSettings.pipe(
              Effect.mapError((cause) =>
                taskError("Could not read schedule task settings.", { taskId: id, cause }),
              ),
            )).scheduledTaskDefaultPlacement);
      const applied = yield* commit(
        Effect.gen(function* () {
          const created = existingTask === null && !(yield* hasTask(id));
          const keptText = keepsOwnRead ? yield* storedPrompt(id) : undefined;
          const written = keptText === undefined ? saved : { ...saved, prompt: keptText };
          yield* saveTask(written, false, scheduleUnchanged ? existingTask.schedule : null, null, {
            token: null,
            secret: null,
            secretChanged: true,
          });
          if (placement !== undefined && created) yield* writePlacement([id], placement, now);
          yield* task.followsDefaultModel
            ? sql`INSERT INTO scheduled_task_default_model (task_id) VALUES (${id})
                  ON CONFLICT (task_id) DO NOTHING`
            : sql`DELETE FROM scheduled_task_default_model WHERE task_id = ${id}`;
          yield* writeCatchUp(id, task.catchUpMissedRun);
          yield* writeRunCondition(id, task.runCondition);
          yield* writePromptFile(id, promptFilePath, keepsOwnRead ? "keep" : null);
          // A copy from a machine without groups leaves this machine's group as it is.
          yield* task.group === undefined
            ? writeGroup(id, undefined, task.enabled ? false : "keep")
            : writeGroup(id, task.group, task.pausedWithGroup === true && !task.enabled);
          yield* writeDelegateProviders(id, task.delegateProviders);
          yield* writeMaxLiveRuns(id, task.maxLiveRuns);
          yield* writeCapExemption(id, task.capExemption);
          yield* writeRoutingConstraints(id, task.routingConstraints);
          // A copy that does not say who made its revision leaves the author unknown here, not
          // the author of the revision it replaces.
          yield* writeChangedBy(id, task.changedBy ?? null);
          yield* bumpRevision(id);
          yield* writeSharing(id, task.shared);
        }),
        "applied",
      );
      return applied;
    });

    const setGroup: ScheduledTaskService["Service"]["setGroup"] = Effect.fn(
      "ScheduledTaskService.setGroup",
    )(function* (input, by) {
      const changed = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [existing] = yield* sql<{ readonly label: string | null }>`
              SELECT g.label
              FROM scheduled_tasks t
              LEFT JOIN scheduled_task_group g ON g.task_id = t.task_id
              WHERE t.task_id = ${input.id}
            `;
            if (existing === undefined) {
              return yield* taskError("Schedule task not found.", { taskId: input.id });
            }
            if (existing.label === input.group) return false;
            yield* writeGroup(input.id, input.group, "keep");
            yield* recordChange(input.id, by);
            return true;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not update schedule task.", { taskId: input.id, cause }),
          ),
        );
      if (changed) {
        yield* notifyChanged;
      }
    });

    const setEnabled: ScheduledTaskService["Service"]["setEnabled"] = Effect.fn(
      "ScheduledTaskService.setEnabled",
    )(function* (input, by) {
      const existing = yield* loadTask(input.id);
      if (existing.enabled === input.enabled) {
        if (existing.pausedWithGroup !== true) return { task: existing };
        // Still a choice made by hand: its group's resume must leave the task alone.
        const { changedBy, revision } = yield* sql
          .withTransaction(
            writeGroup(input.id, undefined, false).pipe(Effect.andThen(recordChange(input.id, by))),
          )
          .pipe(
            Effect.mapError((cause) =>
              taskError("Could not update schedule task.", { taskId: input.id, cause }),
            ),
          );
        yield* notifyChanged;
        const { pausedWithGroup: _cleared, ...task } = existing;
        return { task: { ...task, changedBy, revision } };
      }
      const now = yield* localNow;
      const refusal = input.enabled ? enableRefusal(existing, now) : undefined;
      if (refusal !== undefined) return yield* taskError(refusal, { taskId: input.id });
      const next = nextRunAt({ ...existing, enabled: input.enabled }, now);
      // RETURNING so a task deleted between the load and this UPDATE is a
      // visible not-found error, not a false success.
      const { changedBy, revision } = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const updated = yield* sql<{ task_id: string }>`
              UPDATE scheduled_tasks
              SET enabled = ${input.enabled ? 1 : 0},
                  next_run_at = ${next},
                  backoff_interval_ms = NULL,
                  updated_at = ${iso(now)}
              WHERE task_id = ${input.id}
              RETURNING task_id
            `;
            if (updated.length === 0) {
              return yield* taskError("Schedule task not found.", { taskId: input.id });
            }
            // A task switched by hand is no longer its group pause's to resume.
            yield* writeGroup(input.id, undefined, false);
            return yield* recordChange(input.id, by);
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not update schedule task.", { taskId: input.id, cause }),
          ),
        );
      yield* notifyChanged;
      const { pausedWithGroup: _cleared, ...task } = existing;
      return {
        task: {
          ...task,
          enabled: input.enabled,
          nextRunAt: next,
          updatedAt: iso(now),
          changedBy,
          revision,
        },
      };
    });

    const countEnabled = sql<{
      n: number;
    }>`SELECT COUNT(*) AS n FROM scheduled_tasks WHERE enabled = 1`.pipe(
      Effect.map((rows) => rows[0]?.n ?? 0),
    );

    const holdFleetPause: ScheduledTaskService["Service"]["holdFleetPause"] = Effect.fn(
      "ScheduledTaskService.holdFleetPause",
    )(
      function* ({ pauseId, held }) {
        const heldSince = yield* fleetHoldLock.withPermits(1)(
          Effect.gen(function* () {
            const since = yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* held
                  ? sql`INSERT INTO scheduled_task_fleet_holds (pause_id, held_at)
                      VALUES (${pauseId}, ${iso(yield* localNow)}) ON CONFLICT (pause_id) DO NOTHING`
                  : sql`DELETE FROM scheduled_task_fleet_holds WHERE pause_id = ${pauseId}`;
                const since = yield* readFleetHeldSince;
                if (since === null) yield* restoreFleetPausedTasks;
                return since;
              }),
            );
            yield* Ref.set(fleetHeldSince, since);
            return since;
          }),
        );
        // Wakes the scheduler and webhook dispatch, which skip their reads while nothing is due,
        // and shows the pause in the task list.
        yield* pendingWebhooks.invalidate;
        yield* notifyChanged;
        return { startableTasks: heldSince === null ? yield* countEnabled : 0 };
      },
      Effect.mapError((cause) => taskError("Could not update the fleet pause.", { cause })),
    );

    const setGroupPaused: ScheduledTaskService["Service"]["setGroupPaused"] = Effect.fn(
      "ScheduledTaskService.setGroupPaused",
    )(function* (input, by) {
      const ids = [...new Set(input.ids)];
      const now = yield* localNow;
      // Read before the write, which checks the task is still off, marked and unedited.
      const marked: Array<{ readonly task: ScheduledTask; readonly updatedAt: string }> = [];
      if (!input.paused) {
        for (const id of ids) {
          const [row] = yield* getRows(id).pipe(
            Effect.mapError((cause) =>
              taskError("Could not load schedule task.", { taskId: id, cause }),
            ),
          );
          if (row === undefined || row.enabled === 1 || row.paused_with_group !== 1) continue;
          marked.push({ task: yield* decodeRow(row), updatedAt: row.updated_at });
        }
      }
      const result = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const changed: ScheduledTaskId[] = [];
            const refused: Array<{ readonly id: ScheduledTaskId; readonly message: string }> = [];
            // Only a task in a group can carry the mark that lets a resume turn it back on.
            for (const id of input.paused ? ids : []) {
              const [paused] = yield* sql<{ task_id: ScheduledTaskId }>`
                UPDATE scheduled_tasks
                SET enabled = 0, next_run_at = NULL, backoff_interval_ms = NULL, updated_at = ${iso(now)}
                WHERE task_id = ${id} AND enabled = 1
                  AND EXISTS (SELECT 1 FROM scheduled_task_group g WHERE g.task_id = ${id})
                RETURNING task_id
              `;
              if (paused === undefined) continue;
              yield* writeGroup(id, undefined, true);
              yield* recordChange(id, by);
              changed.push(paused.task_id);
            }
            for (const { task, updatedAt } of marked) {
              const refusal = enableRefusal(task, now);
              const [settled] =
                refusal === undefined
                  ? yield* sql<{ task_id: ScheduledTaskId }>`
                      UPDATE scheduled_tasks
                      SET enabled = 1,
                          next_run_at = ${nextRunAt({ ...task, enabled: true }, now)},
                          updated_at = ${iso(now)}
                      WHERE task_id = ${task.id} AND enabled = 0 AND updated_at = ${updatedAt}
                        AND EXISTS (SELECT 1 FROM scheduled_task_group g
                          WHERE g.task_id = ${task.id} AND g.paused_with_group = 1)
                      RETURNING task_id
                    `
                  : yield* sql<{ task_id: ScheduledTaskId }>`
                      UPDATE scheduled_task_group SET paused_with_group = 0
                      WHERE task_id = ${task.id} AND paused_with_group = 1
                        AND EXISTS (SELECT 1 FROM scheduled_tasks t WHERE t.task_id = ${task.id}
                          AND t.enabled = 0 AND t.updated_at = ${updatedAt})
                      RETURNING task_id
                    `;
              if (settled === undefined) continue;
              if (refusal === undefined) {
                yield* writeGroup(task.id, undefined, false);
                changed.push(settled.task_id);
              } else {
                refused.push({ id: settled.task_id, message: refusal });
              }
              yield* recordChange(task.id, by);
            }
            return { ids: changed, refused };
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not update schedule tasks.", { cause }),
          ),
        );
      if (result.ids.length > 0 || result.refused.length > 0) yield* notifyChanged;
      return result;
    });

    const setPlacement: ScheduledTaskService["Service"]["setPlacement"] = Effect.fn(
      "ScheduledTaskService.setPlacement",
    )(function* (input) {
      const now = yield* localNow;
      const changed = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* writePlacement(input.ids, input.placement, now);
            // An editor open on a task must see that its placement moved.
            yield* Effect.forEach(rows, (row) => bumpRevision(row.task_id), { discard: true });
            return rows;
          }),
        )
        .pipe(Effect.mapError((cause) => taskError("Could not update schedule tasks.", { cause })));
      if (changed.length > 0) yield* notifyChanged;
      return { ids: changed.map((row) => row.task_id) };
    });

    const reorderPinned: ScheduledTaskService["Service"]["reorderPinned"] = Effect.fn(
      "ScheduledTaskService.reorderPinned",
    )(function* (input) {
      const orderedAt = iso(yield* localNow);
      const changed = yield* sql
        .withTransaction(
          Effect.forEach(
            input.assignments,
            ({ id, orderKey }) =>
              sql<{ task_id: ScheduledTaskId }>`
              UPDATE scheduled_task_sidebar
              SET pin_order_key = ${orderKey}, pin_ordered_at = ${orderedAt}
              WHERE task_id = ${id} AND pinned_at IS NOT NULL
                AND EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${id})
              RETURNING task_id
            `,
          ),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not reorder pinned schedule tasks.", { cause }),
          ),
        );
      const ids = changed.flat().map((row) => row.task_id);
      if (ids.length > 0) yield* notifyChanged;
      return { ids };
    });

    const setFollowsDefaultModel: ScheduledTaskService["Service"]["setFollowsDefaultModel"] =
      Effect.fn("ScheduledTaskService.setFollowsDefaultModel")(function* (input, by) {
        // Only the flag changes: a task's own model stays stored, so turning it off restores it.
        const changed = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const rows = yield* input.followsDefaultModel
                ? sql<{ task_id: ScheduledTaskId }>`
                    INSERT INTO scheduled_task_default_model (task_id)
                    SELECT task_id FROM scheduled_tasks WHERE task_id IN ${sql.in(input.ids)}
                    ON CONFLICT (task_id) DO NOTHING
                    RETURNING task_id
                  `
                : sql<{ task_id: ScheduledTaskId }>`
                    DELETE FROM scheduled_task_default_model
                    WHERE task_id IN ${sql.in(input.ids)}
                    RETURNING task_id
                  `;
              yield* Effect.forEach(rows, (row) => recordChange(row.task_id, by), {
                discard: true,
              });
              return rows;
            }),
          )
          .pipe(
            Effect.mapError((cause) => taskError("Could not update schedule tasks.", { cause })),
          );
        if (changed.length > 0) yield* notifyChanged;
        return { ids: changed.map((row) => row.task_id) };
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
      deleteRow(input.id, input.expectedRevision).pipe(
        Effect.andThen(forgetWebhookTask(input.id)),
        Effect.andThen(notifyChanged),
        Effect.as({ id: input.id }),
      );

    const applyNoWorkBackoff = Effect.fnUntraced(function* (
      id: ScheduledTaskId,
      runId: string,
      completedAt: string,
    ) {
      // Fleet-wide claims key off shared time slots. One copy cannot move those slots on its own.
      const [row] = yield* sql<{
        readonly schedule_json: string;
        readonly next_run_at: string;
        readonly backoff_interval_ms: number | null;
      }>`
        SELECT schedule_json, next_run_at, backoff_interval_ms FROM scheduled_tasks
        WHERE task_id = ${id} AND enabled = 1 AND next_run_at IS NOT NULL
          AND last_run_id = ${runId} AND last_run_status = 'succeeded'
          AND NOT EXISTS (SELECT 1 FROM scheduled_task_run_conditions WHERE task_id = ${id})
          AND NOT EXISTS (SELECT 1 FROM scheduled_task_shared WHERE task_id = ${id} AND run_on = 'one')
      `.pipe(NodeSqliteClient.readOnly);
      if (row === undefined) return;
      const decoded = yield* Effect.result(decodeScheduleJson(row.schedule_json));
      if (Result.isFailure(decoded) || decoded.success.type !== "interval") return;
      const schedule = decoded.success;
      const base = Math.max(schedule.everyMs, MIN_SCHEDULED_TASK_INTERVAL_MS);
      if (base >= MAX_INTERVAL_BACKOFF_MS) return;
      const from = DateTime.makeUnsafe(completedAt);
      // A late report cannot move an occurrence the scheduler or an edit has already moved.
      if (row.next_run_at !== nextRunAt({ enabled: true, schedule }, from)) return;
      const interval = Math.min(MAX_INTERVAL_BACKOFF_MS, 2 * (row.backoff_interval_ms ?? base));
      const next = iso(DateTime.addDuration(from, interval));
      yield* sql`
        UPDATE scheduled_tasks SET backoff_interval_ms = ${interval}, next_run_at = ${next}
        WHERE task_id = ${id}
      `;
    });

    const reportRunResult: ScheduledTaskService["Service"]["reportRunResult"] = Effect.fn(
      "ScheduledTaskService.reportRunResult",
    )(function* (input) {
      const taskId = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [run] = yield* sql<{
              readonly run_id: string;
              readonly task_id: ScheduledTaskId;
              readonly outcome: string;
              readonly completed_at: string | null;
              readonly trigger: string;
              readonly reported_outcome: string | null;
            }>`
              SELECT run_id, task_id, outcome, completed_at, trigger, reported_outcome
              FROM scheduled_task_runs
              WHERE thread_id = ${input.threadId} AND outcome <> 'skipped'
              ORDER BY started_at DESC
              LIMIT 1
            `;
            if (run === undefined) {
              return yield* taskError("This chat is not a scheduled task run.", {});
            }
            if (run.reported_outcome !== null) {
              return yield* taskError("This run already reported its result.", {
                taskId: run.task_id,
              });
            }
            if (run.outcome === "running") {
              return yield* taskError("The run is still being recorded. Report again shortly.", {
                taskId: run.task_id,
              });
            }
            const failed = input.outcome === "incomplete";
            yield* sql`
              UPDATE scheduled_task_runs
              SET reported_outcome = ${input.outcome},
                  reported_summary = ${input.summary},
                  outcome = ${failed ? "failed" : run.outcome},
                  error = CASE WHEN ${failed ? 1 : 0} = 1 THEN ${input.summary} ELSE error END
              WHERE run_id = ${run.run_id}
            `;
            if (failed) {
              yield* sql`
                UPDATE scheduled_tasks
                SET last_run_status = 'failed', last_run_error = ${input.summary}
                WHERE task_id = ${run.task_id} AND last_run_id = ${run.run_id}
                  AND last_run_status = 'succeeded'
              `;
            }
            if (
              input.outcome === "no_work" &&
              run.outcome === "succeeded" &&
              run.completed_at !== null &&
              (run.trigger === "scheduled" || run.trigger === "catch_up")
            ) {
              yield* applyNoWorkBackoff(run.task_id, run.run_id, run.completed_at);
            }
            return run.task_id;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not record the run's reported result.", { cause }),
          ),
        );
      yield* notifyChanged;
      return taskId;
    });

    const deleteForThread = Effect.fn("ScheduledTaskService.deleteForThread")(function* (
      threadId: ThreadId,
    ) {
      // Check the current binding in the transaction: an automation may have
      // been unbound or moved since thread deletion queued this cleanup.
      const removed = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const bound = yield* sql<{ task_id: ScheduledTaskId }>`
              SELECT task_id FROM scheduled_tasks WHERE thread_id = ${threadId}
            `;
            yield* Effect.forEach(bound, ({ task_id }) => deleteLocalRows(task_id), {
              discard: true,
            });
            return bound;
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
      // The project is part of what an editor shows, so the revision moves with it.
      const moved = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ task_id: ScheduledTaskId }>`
              UPDATE scheduled_tasks SET project_id = ${input.projectId}
              WHERE project_id != ${input.projectId} AND thread_id IN ${sql.in(input.threadIds)}
              RETURNING task_id
            `;
            yield* Effect.forEach(rows, ({ task_id }) => bumpRevision(task_id), { discard: true });
            return rows;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not move the thread's schedule tasks.", { cause }),
          ),
        );
      if (moved.length > 0) yield* notifyChanged;
    });

    const runNow: ScheduledTaskService["Service"]["runNow"] = Effect.fn(
      "ScheduledTaskService.runNow",
    )(function* (input: ScheduledTaskRunNowInput) {
      const task = yield* loadTask(input.id);
      if (task.schedule.type === "webhook") {
        return yield* taskError("Webhook tasks run when their URL receives a request.", {
          taskId: input.id,
        });
      }
      // Other runs start in fibers the service owns and stop with them at shutdown. This one
      // would run in the request's fiber, which a client that disconnects interrupts.
      return yield* runTask(task, "manual").pipe(
        Effect.forkIn(serviceScope),
        Effect.flatMap(Fiber.join),
        Effect.mapError((cause) =>
          isScheduledTaskError(cause)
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

    const starvationReading = yield* Ref.make<{
      readonly since: string;
      readonly readAtNanos: bigint;
      readonly shortage: MemoryShortage | null;
      readonly holder: MemoryHolder | null;
    } | null>(null);
    const starvationWarnedSince = yield* Ref.make<string | null>(null);
    const starvationReadPermit = yield* Semaphore.make(1);
    // Listing processes takes a second or more on macOS, and clients ask every minute.
    const readStarvedMemory = Effect.fn("ScheduledTaskService.readStarvedMemory")(function* (
      since: string,
    ) {
      const nowNanos = yield* Clock.monotonicTimeNanos;
      const held = yield* Ref.get(starvationReading);
      if (held?.since === since && nowNanos - held.readAtNanos < MEMORY_STARVATION_REREAD_NANOS) {
        return held;
      }
      const [shortage, holder] = yield* Effect.all(
        [memoryAdmission.shortage, memoryAdmission.largestHolder],
        { concurrency: 2 },
      );
      const reading = { since, readAtNanos: nowNanos, shortage, holder };
      yield* Ref.set(starvationReading, reading);
      if (shortage !== null && (yield* Ref.getAndSet(starvationWarnedSince, since)) !== since) {
        yield* Effect.logWarning("Memory has refused every scheduled run here for an hour", {
          since,
          memory: MemoryAdmission.describeMemoryShortage(shortage),
          largestHolder: holder,
        });
      }
      return reading;
    }, starvationReadPermit.withPermits(1));

    const memoryStarvation: ScheduledTaskService["Service"]["memoryStarvation"] = Effect.gen(
      function* () {
        const [streak] = yield* sql<{
          readonly since: string | null;
          readonly latest_at: string | null;
          readonly refusals: number;
        }>`
          SELECT MIN(started_at) AS since, MAX(started_at) AS latest_at,
            COUNT(DISTINCT started_at) AS refusals
          FROM scheduled_task_runs
          WHERE skip_reason = 'memory' AND started_at > (${lastScheduledStart})
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError((cause) => taskError("Could not read scheduled task runs.", { cause })),
        );
        if (
          streak?.since == null ||
          streak.latest_at == null ||
          streak.refusals < MEMORY_STARVATION_MIN_REFUSALS
        ) {
          return null;
        }
        const now = yield* DateTime.now;
        if (Date.parse(streak.since) > DateTime.toEpochMillis(now) - MEMORY_STARVATION_AFTER_MS) {
          return null;
        }
        const reading = yield* readStarvedMemory(streak.since);
        // Memory that frees lets the next occurrence start, which ends the streak.
        if (reading.shortage === null) return null;
        return {
          since: streak.since,
          latestAt: streak.latest_at,
          shortage: reading.shortage,
          holder: reading.holder,
        };
      },
    ).pipe(Effect.withSpan("ScheduledTaskService.memoryStarvation"));

    const recentRunCounts: ScheduledTaskService["Service"]["recentRunCounts"] = Effect.fn(
      "ScheduledTaskService.recentRunCounts",
    )(function* () {
      const now = yield* DateTime.now;
      const daysAgo = (days: number) =>
        utcDay(DateTime.formatIso(DateTime.subtract(now, { days })));
      const rows = yield* sql<{
        readonly task_id: ScheduledTaskId;
        readonly outcome: string;
        readonly skip_reason: string;
        readonly last_7_days: number;
        readonly last_30_days: number;
      }>`
        SELECT task_id, outcome, skip_reason,
          sum(CASE WHEN day >= ${daysAgo(6)} THEN count ELSE 0 END) AS last_7_days,
          sum(count) AS last_30_days
        FROM scheduled_task_daily_counts WHERE day >= ${daysAgo(29)}
        GROUP BY task_id, outcome, skip_reason
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) => taskError("Could not count scheduled task runs.", { cause })),
      );
      type Counts = { outcomes: Record<string, number>; skipReasons: Record<string, number> };
      const counts = new Map<ScheduledTaskId, { last7Days: Counts; last30Days: Counts }>();
      const add = (into: Counts, row: (typeof rows)[number], count: number) => {
        // Zero when a bucket's runs are all older than the window or settled to another outcome.
        if (count <= 0) return;
        into.outcomes[row.outcome] = (into.outcomes[row.outcome] ?? 0) + count;
        if (row.outcome === "skipped") {
          into.skipReasons[row.skip_reason] = (into.skipReasons[row.skip_reason] ?? 0) + count;
        }
      };
      for (const row of rows) {
        let task = counts.get(row.task_id);
        if (task === undefined) {
          task = {
            last7Days: { outcomes: {}, skipReasons: {} },
            last30Days: { outcomes: {}, skipReasons: {} },
          };
          counts.set(row.task_id, task);
        }
        add(task.last7Days, row, row.last_7_days);
        add(task.last30Days, row, row.last_30_days);
      }
      return counts;
    });

    const listWithRecentRunCounts = Effect.gen(function* () {
      const result = yield* list();
      const counts = yield* recentRunCounts();
      // The task row tracks actual runs. Quiet skips live in the occurrence history instead.
      const errorSkips = yield* sql<{ readonly task_id: ScheduledTaskId }>`
        SELECT task_id FROM (
          SELECT task_id, outcome, error, check_json,
            ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY started_at DESC, run_id DESC) AS rank
          FROM scheduled_task_runs
        )
        WHERE rank = 1 AND outcome = 'skipped' AND (
          NULLIF(trim(error), '') IS NOT NULL OR json_extract(check_json, '$.outcome') = 'failed'
        )
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) =>
          taskError("Could not read the latest scheduled task outcomes.", { cause }),
        ),
      );
      const skippedWithError = new Set(errorSkips.map(({ task_id }) => task_id));
      return {
        ...result,
        tasks: result.tasks.map((task) => ({
          ...task,
          ...(skippedWithError.has(task.id) ? { lastOccurrenceSkippedWithError: true } : {}),
          // Only a held-occurrence skip writes this error onto the row, and never over a run that
          // failed; a run that fails afterwards replaces it. Later quiet skips leave the row alone.
          lastActualRunFailed:
            task.lastRunStatus === "failed" && task.lastRunError !== HELD_OCCURRENCE_ERROR,
          recentRunCounts: counts.get(task.id)?.last7Days ?? { outcomes: {}, skipReasons: {} },
        })),
      };
    });

    const subscribeList: ScheduledTaskService["Service"]["subscribeList"] = () =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Subscribe before reading to buffer concurrent changes.
          const subscription = yield* PubSub.subscribe(changesPubSub);
          return Stream.concat(
            Stream.fromEffect(listWithRecentRunCounts),
            Stream.fromSubscription(subscription).pipe(
              Stream.mapEffect(() => listWithRecentRunCounts),
            ),
          );
        }),
      );

    const listRuns: ScheduledTaskService["Service"]["listRuns"] = (input) =>
      sql<RunRecordRow>`
        SELECT run_id, trigger, scheduled_for, started_at, completed_at, outcome, thread_id,
          error, skip_reason, ran_on, failover_from, failover_to, failover_reason,
          failover_mcp_servers_json, check_json, usage_limit_json, memory_json,
          unresolved_fallbacks_json
        FROM scheduled_task_runs WHERE task_id = ${input.id}
        ORDER BY started_at DESC, run_id DESC
        LIMIT ${RUN_HISTORY_RETENTION + QUIET_SKIP_REASONS.length * QUIET_SKIP_RETENTION}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => ({
          runs: rows.flatMap((row) => {
            const unresolvedFallbacks =
              row.unresolved_fallbacks_json === null
                ? undefined
                : Option.getOrUndefined(
                    decodeRunUnresolvedFallbacksJson(row.unresolved_fallbacks_json),
                  );
            return Option.toArray(
              decodeRunRecord({
                id: row.run_id,
                trigger: row.trigger,
                scheduledFor: row.scheduled_for,
                startedAt: row.started_at,
                completedAt: row.completed_at,
                outcome: row.outcome,
                // A running run names its chat before the chat exists.
                threadId: row.outcome === "running" ? null : row.thread_id,
                error: row.error,
                skipReason: row.skip_reason,
                ranOn: row.ran_on,
                failover:
                  row.failover_from === null || row.failover_to === null
                    ? null
                    : {
                        from: row.failover_from,
                        to: row.failover_to,
                        ...(row.failover_reason === null ? {} : { reason: row.failover_reason }),
                        ...(row.failover_mcp_servers_json === null
                          ? {}
                          : Option.match(decodeMcpServersJson(row.failover_mcp_servers_json), {
                              onNone: () => ({}),
                              onSome: (mcpServers) => ({ mcpServers }),
                            })),
                      },
                check:
                  row.check_json === null
                    ? null
                    : Option.getOrNull(decodeRunCheckJson(row.check_json)),
                usageLimit:
                  row.usage_limit_json === null
                    ? null
                    : Option.getOrNull(decodeRunUsageLimitJson(row.usage_limit_json)),
                memory:
                  row.memory_json === null
                    ? null
                    : Option.getOrNull(decodeRunMemoryJson(row.memory_json)),
                ...(unresolvedFallbacks?.length ? { unresolvedFallbacks } : {}),
              }),
            );
          }),
        })),
        Effect.mapError((cause) =>
          taskError("Could not list schedule task runs.", { taskId: input.id, cause }),
        ),
      );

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

    const markDeliveryFailed = (deliveryId: string, message: string) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const [updated] = yield* sql<{ task_id: string }>`
              UPDATE scheduled_task_webhook_deliveries
              SET outcome = 'dispatch_failed', error = ${message}
              WHERE delivery_id = ${deliveryId}
              RETURNING task_id
            `;
            // An oversized prompt moves the row into the suppression bucket.
            if (updated !== undefined)
              yield* pruneDeliveries(updated.task_id, deliveryBucket("dispatch_failed", message));
          }),
        )
        .pipe(Effect.ignore);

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

    const removePendingDelivery = (deliveryId: string) =>
      sql`DELETE FROM scheduled_task_webhook_pending WHERE delivery_id = ${deliveryId}`.pipe(
        Effect.mapError(dedupeError),
      );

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
        // Redelivery can reuse this row's primary key as soon as its relay claim is released.
        yield* removePendingDelivery(deliveryId);
      },
      (effect) => sql.withTransaction(effect).pipe(Effect.mapError(dedupeError)),
    );

    const runWebhookDelivery = Effect.fn("ScheduledTaskService.runWebhookDelivery")(function* (
      task: ScheduledTask,
      deliveryId: string,
      prompt: string,
    ) {
      const runOutcome = (outcome: "started" | "skipped" | "failed") =>
        Effect.all([
          Effect.annotateCurrentSpan({ "scheduled_task.webhook.run_outcome": outcome }),
          Metrics.increment(Metrics.webhookRunsTotal, { outcome }),
        ]);
      const dispatched = yield* Ref.make(false);
      return yield* runTask(task, "webhook", { deliveryId, prompt, dispatched }).pipe(
        Effect.flatMap((result) =>
          "held" in result
            ? Effect.succeed(false)
            : (result.dispatchFailed
                ? runOutcome("failed").pipe(
                    Effect.andThen(markDeliveryFailed(deliveryId, "The run failed to start.")),
                    Effect.andThen(releaseFailedDelivery(deliveryId)),
                  )
                : runOutcome("started").pipe(Effect.andThen(removePendingDelivery(deliveryId)))
              ).pipe(Effect.as(true)),
        ),
        Effect.catchTags({
          WebhookDeliverySkipped: (skipped) =>
            runOutcome("skipped").pipe(
              Effect.andThen(markDeliveryFailed(deliveryId, skipped.reason)),
              Effect.andThen(releaseFailedDelivery(deliveryId)),
              Effect.as(true),
            ),
        }),
        // Dispatch success owns the replay key even if later bookkeeping fails.
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            if (Cause.hasInterruptsOnly(cause)) return yield* Effect.interrupt;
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
                receivedAtMs: DateTime.toEpochMillis(receivedAt),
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
          const checkCapacity = Effect.gen(function* () {
            const [row] = yield* sql<{
              count: number;
            }>`SELECT (
                SELECT COUNT(*) FROM scheduled_task_webhook_pending
                WHERE task_id = ${task.id} AND state IN ('pending', 'dispatching', 'running')
              ) + EXISTS (
                SELECT 1 FROM scheduled_tasks t
                WHERE t.task_id = ${task.id} AND t.last_run_status = 'running'
                  AND t.last_run_webhook_delivery_id IS NOT NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM scheduled_task_webhook_pending p
                    WHERE p.delivery_id = t.last_run_webhook_delivery_id AND p.state = 'running'
                  )
              ) AS count`;
            if ((row?.count ?? 0) >= WEBHOOK_MAX_QUEUED_PER_TASK)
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
          yield* refundRejectionSlot;
          const admitted = yield* admit(
            Effect.gen(function* () {
              const outcome = yield* acceptImmediateWebhookDedupe(
                task,
                request,
                deliveryId,
                DateTime.toEpochMillis(now),
                rendered.prompt,
                checkCapacity.pipe(Effect.andThen(reserve)),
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
          );
          if (typeof admitted !== "string") {
            if (admitted.log) yield* log("rate_limited");
            yield* observe(admitted.outcome);
            return yield* releaseClaim({
              _tag: "rate_limited",
              outcome: admitted.outcome,
            } as const);
          }
          if (admitted === "duplicate") {
            yield* observe("duplicate");
            return yield* releaseClaim({
              _tag: "accepted",
              deliveryId,
              outcome: "duplicate",
            } as const);
          }
          yield* observe("accepted");
          // The persisted delivery owns the replay claim before a worker can start it.
          claimAcquired = false;
          const permit = yield* webhookPermit(task.id);
          yield* Effect.gen(function* () {
            if ((yield* isUpdateDraining()) || (yield* isFleetHeld)) return;
            const pending = yield* sql`SELECT 1 FROM scheduled_task_webhook_pending
              WHERE delivery_id = ${deliveryId} AND state IN ('pending', 'dispatching')`.pipe(
              NodeSqliteClient.readOnly,
            );
            if (pending.length > 0) yield* runWebhookDelivery(task, deliveryId, rendered.prompt);
          }).pipe(
            permit.withPermits(1),
            // A relay-delivered webhook is traced to the relay; the run it starts is local work
            // whose spans carry workspace paths.
            withLocalTracing,
            Effect.catch((cause) =>
              Effect.logWarning("Immediate webhook dispatch failed", { taskId: task.id, cause }),
            ),
            Effect.forkIn(serviceScope),
          );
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
      if (
        (yield* isUpdateDraining()) ||
        (yield* isFleetHeld) ||
        (yield* pendingWebhooks.isIdle(now))
      )
        return;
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
            while (!(yield* isUpdateDraining())) {
              const [entry] = yield* sql<{
                delivery_id: string;
                task_json: string;
                request_json: string;
                state: string;
              }>`
              SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
              WHERE task_id = ${taskId} AND state IN ('dispatching', 'running', 'completed', 'failed') ORDER BY due_at, rowid LIMIT 1
            `.pipe(NodeSqliteClient.readOnly);
              if (entry === undefined) return;
              if (entry.state === "completed" || entry.state === "failed") {
                if (entry.state === "failed") {
                  yield* markDeliveryFailed(entry.delivery_id, "The run failed to start.");
                  yield* releaseFailedDelivery(entry.delivery_id);
                } else yield* removePendingDelivery(entry.delivery_id);
                continue;
              }
              const prepared = yield* Effect.gen(function* () {
                // A running row was already sent, so recovery keeps the prompt it was sent with.
                const current = entry.state === "dispatching" ? yield* findTask(taskId) : null;
                const snapshot = yield* decodePendingTask(entry.task_json);
                // The snapshot keeps the identity runTask checks; the prompt is the one saved now.
                const task =
                  current?.createdAt === snapshot.createdAt && current.prompt !== snapshot.prompt
                    ? { ...snapshot, prompt: current.prompt }
                    : snapshot;
                const request = yield* decodePendingRequest(entry.request_json);
                const taskJson = task === snapshot ? null : yield* encodePendingTask(task);
                if ("prompt" in request) return { task, taskJson, prompt: request.prompt };
                const frameId = Buffer.from(yield* random.randomBytes(6)).toString("hex");
                const rendered = renderWebhookPrompt(task.prompt, request, frameId);
                return { task, taskJson, prompt: rendered.prompt, rendered };
              }).pipe(Effect.exit);
              if (Exit.isFailure(prepared)) {
                if (Cause.hasInterruptsOnly(prepared.cause))
                  return yield* Effect.failCause(prepared.cause);
                yield* markDeliveryFailed(
                  entry.delivery_id,
                  "The pending webhook payload could not be prepared.",
                );
                yield* releaseFailedDelivery(entry.delivery_id);
                continue;
              }
              const { task, taskJson, prompt, rendered } = prepared.value;
              if (prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
                yield* markDeliveryFailed(entry.delivery_id, PROMPT_TOO_LONG);
                yield* releaseFailedDelivery(entry.delivery_id);
              } else {
                if (taskJson !== null)
                  yield* sql`UPDATE scheduled_task_webhook_pending SET task_json = ${taskJson} WHERE delivery_id = ${entry.delivery_id}`;
                if (rendered !== undefined)
                  yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'accepted', error = NULL, rendered_prompt = ${loggedWebhookPrompt(rendered.prompt)}, missing_fields_json = ${encodeMissingFieldsJson(rendered.missing)} WHERE delivery_id = ${entry.delivery_id}`;
                else if (entry.state === "running")
                  yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'accepted', error = NULL WHERE delivery_id = ${entry.delivery_id}`;
                if (!(yield* runWebhookDelivery(task, entry.delivery_id, prompt))) return;
              }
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

    const readmitUsageWaits = Effect.fn("ScheduledTaskService.readmitUsageWaits")(function* () {
      if (Option.isNone(accountRouting)) return;
      let cursor = "";
      while (true) {
        const rows = yield* sql<{
          task_id: ScheduledTaskId;
          updated_at: string;
          next_run_at: string | null;
        }>`
          SELECT t.task_id, t.updated_at, t.next_run_at FROM scheduled_tasks t
          WHERE t.task_id > ${cursor} AND t.enabled = 1
            AND t.last_run_at IS NULL AND t.last_run_status <> 'running'
            AND json_extract(t.schedule_json, '$.type') = 'once'
            AND EXISTS (
              SELECT 1 FROM scheduled_task_runs r WHERE r.task_id = t.task_id
                AND r.completed_at = t.updated_at
                AND (
                  (r.skip_reason = 'usage_limited'
                    AND json_extract(r.usage_limit_json, '$.until') IS t.next_run_at)
                  OR (r.skip_reason = 'auto_route_unavailable' AND t.next_run_at IS NULL
                    AND r.trigger IN ('scheduled', 'catch_up'))
                )
            )
          ORDER BY t.task_id LIMIT 100
        `;
        for (const row of rows) {
          const task = yield* findTask(row.task_id);
          if (task === null || task.updatedAt !== row.updated_at) continue;
          if ((yield* usageBlockFor(task, { cachedOnly: true })) !== null) continue;
          const now = iso(yield* localNow);
          const moved = yield* sql`
            UPDATE scheduled_tasks SET next_run_at = ${now}, updated_at = ${now}
            WHERE task_id = ${task.id} AND updated_at = ${row.updated_at}
              AND enabled = 1 AND next_run_at IS ${row.next_run_at} AND last_run_at IS NULL
              AND last_run_status <> 'running'
            RETURNING task_id
          `;
          if (moved.length > 0) yield* notifyChanged;
        }
        if (rows.length < 100) return;
        cursor = rows[rows.length - 1]!.task_id;
      }
    });
    const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    if (Option.isSome(registry)) {
      yield* Stream.merge(
        Stream.fromEffect(registry.value.getProviders),
        registry.value.streamChanges,
      ).pipe(
        Stream.map((providers) =>
          JSON.stringify(
            providers.map((provider) => [
              provider.instanceId,
              provider.enabled,
              provider.installed,
              provider.auth.status,
              provider.status,
              provider.availability,
              provider.billingKind,
              provider.models,
              provider.usageLimits?.credits,
              provider.payPerUse?.balanceState,
              provider.usageLimits?.usageAllowed,
              provider.usageLimits?.windows.map((window) => [
                window.id,
                window.usedPercent,
                window.resetsAt,
              ]),
            ]),
          ),
        ),
        Stream.changes,
        Stream.runForEach(() =>
          readmitUsageWaits().pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not readmit schedule tasks waiting for usage", { cause }),
            ),
          ),
        ),
        Effect.forkIn(serviceScope),
      );
    }

    // Following tasks list the model settings resolve for them, so default changes re-send it.
    yield* serverSettings.streamChanges.pipe(
      Stream.map((settings) =>
        JSON.stringify([
          settings.scheduledTaskModelSelection,
          settings.defaultModelSelection,
          Object.entries(settings.projectSettingsOverrides).map(([projectId, overrides]) => [
            projectId,
            overrides.defaultModelSelection,
          ]),
        ]),
      ),
      Stream.changes,
      Stream.runForEach(() => PubSub.publish(changesPubSub, undefined)),
      Effect.forkIn(serviceScope),
    );

    return ScheduledTaskService.of({
      list,
      subscribeList,
      subscribeChanges: PubSub.subscribe(changesPubSub).pipe(Effect.map(Stream.fromSubscription)),
      upsert,
      setEnabled,
      setPlacement,
      setGroupPaused,
      holdFleetPause,
      holdLaunches: Ref.set(launchesHeld, true),
      releaseLaunches: Ref.set(launchesHeld, false).pipe(Effect.andThen(notifyChanged)),
      setGroup,
      reorderPinned,
      setFollowsDefaultModel,
      delete: deleteTask,
      applyShared,
      sharedCopies,
      sharedActivity,
      knownMachineIds,
      claimOccurrence,
      deleteForThread,
      reportRunResult,
      moveThreadTasks,
      runNow,
      liveRuns,
      listRuns,
      recentRunCounts,
      memoryStarvation,
      rotateWebhookToken,
      listWebhookDeliveries,
      getWebhookDelivery,
      triggerWebhook,
    });
  }),
);
