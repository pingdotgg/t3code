// @effect-diagnostics nodeBuiltinImport:off
import { CheckpointScopeId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import {
  OrchestrationV2AppThreadJson,
  OrchestrationV2ProviderSessionJson,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  type ServerSettings,
  type ServerSettingsError,
  type StorageCleanupReport,
  StorageCleanupReportEntry,
  type WorktreeCleanupRules,
} from "@t3tools/contracts/settings";
import type { TerminalSummary } from "@t3tools/contracts/terminal";
import * as NodeFSP from "node:fs/promises";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { resolveWorktreeT3Home } from "@t3tools/shared/devHome";
import { compactLegacyId } from "@t3tools/provider-core/server/compactId";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import type { PlatformError } from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { parse as parseYaml } from "yaml";

import * as ServerConfig from "./config.ts";
import * as GitManager from "./git/GitManager.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import { scratchFolderRoot } from "./project/ManagedProjectFolders.ts";
import {
  provenTaskResultReadsSql,
  publicationTransferIdSql,
  recordedTaskReadsSql,
  resultFingerprint,
} from "./orchestration-v2/taskResultReadEvidence.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import { checkpointRefForScopeOrdinal } from "./orchestration-v2/CheckpointService.ts";
import { threadHasQueuedTurnStart } from "./orchestration-v2/ThreadSettlementService.ts";
import { MAX_OVERDUE_ARM_MS } from "./orchestration-v2/UsageLimitRecoveryWorker.ts";
import * as WorktreeBranchSync from "./orchestration-v2/WorktreeBranchSync.ts";
import { forkParked } from "./serverActivation.ts";
import * as Settings from "./serverSettings.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import {
  isFilesystemRoot,
  managedWorktreesDirectories,
  makeIsManagedWorktreePath,
} from "./worktreesDirectory.ts";
import * as CheckpointCaptureIndex from "./vcs/checkpointCaptureIndex.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { gitErrorLines, isNonRepositoryGitStderr } from "./vcs/GitVcsDriverCore.ts";
import {
  isLinkedWorktree,
  prepareLinkedWorktreeRemoval,
  windowsRemovalStages,
} from "./vcs/worktreeRemoval.ts";
import { gitOutputLine } from "@t3tools/shared/git";
import {
  checkoutActivityFloor,
  decodeReleaseRequest,
  hasNonDirectoryParent,
  finishInterruptedRemoval,
  missingReleaseRegistrationHold,
  finishWindowsSetupRemoval,
  restoreStagedWindowsCheckout,
  observedCheckoutPath,
  readWorktreeReleaseQueueHealth,
  summarizeWorktreeReleaseQueue,
  worktreeReleaseName,
  worktreeOwner,
  releasePath,
  releaseReceiptPath,
  releaseHold,
  trackedPosixMetadataHold,
  type ReleaseRequest,
} from "./workspace/worktreeRelease.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import {
  WorktreeOwnershipStore,
  directoryEntryExists,
  makeWorktreeOwnershipStore,
  releaseDigest,
  type ReleaseStage,
  type WorkspaceState,
} from "./workspace/WorktreeOwnershipStore.ts";
import {
  existingWorkspacePath,
  isWorkspaceLeasePathError,
  observeWorkspaceStarts,
  withWorkspaceLease,
  type WorkspaceLeasePathError,
} from "./workspace/workspaceLease.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { isNetworkPath } from "@t3tools/shared/path";
import { setupStageName } from "../../../scripts/lib/worktree-setup-proof.ts";

const decodeCleanupThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJson),
);
const decodeCleanupSession = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJson),
);
const decodeWorktreeLeftovers = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ adminDir: Schema.String, entry: StorageCleanupReportEntry })),
  ),
);
// pnpm 11 writes this file as JSON, older versions as YAML.
const decodePnpmModulesManifest = Schema.decodeUnknownEffect(
  Schema.Struct({
    storeDir: Schema.String,
    virtualStoreDir: Schema.optional(Schema.String),
  }),
);

class PnpmModulesManifestParseError extends Schema.TaggedError<PnpmModulesManifestParseError>()(
  "PnpmModulesManifestParseError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not parse the pnpm modules manifest.";
  }
}

class WorktreeDirectoryReadError extends Schema.TaggedError<WorktreeDirectoryReadError>()(
  "WorktreeDirectoryReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read a worktree directory.";
  }
}

const DAY_MS = 86_400_000;
// Windows runners under load stall plain Git reads past the 30 s default, which fails a release that is otherwise safe.
const CLEANUP_GIT_TIMEOUT_MS = 300_000;
// Give settle scripts time to open terminals that protect the worktree.
const SETTLE_SCRIPT_GRACE_MS = 60_000;
// Worktree creation can precede its thread row, including review-guide checkouts.
const ORPHAN_WORKTREE_GRACE_MS = 60 * 60 * 1_000;
// One transaction for 12,283 packed refs passed the 30 s Git deadline on a loaded Mac, so a
// large backlog never shrank. Each batch commits on its own; the next sweep resumes the rest.
export const CHECKPOINT_REF_DELETE_BATCH_SIZE = 1_000;

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const REPORT_ENTRY_LIMIT = 200;
const isGitCommandError = Schema.is(GitCommandError);
const errorCode = (error: PlatformError) => {
  const cause = error.reason.cause;
  return cause instanceof Error && "code" in cause ? cause.code : undefined;
};
const encodeMemberIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

function cleanupFailureReason(error: { readonly message: string }) {
  return isGitCommandError(error)
    ? `${error.command}: ${error.detail.split(/\r?\n/)[0]}${error.reason ? ` (${error.reason})` : ""}`
    : (error.message.split(/\r?\n/)[0] ?? error.message);
}

const worktreeCleanupEnabled = (rules: WorktreeCleanupRules) =>
  rules.worktreeAfterDays !== null ||
  rules.worktreeSettledAfterDays !== null ||
  rules.worktreeOnMerge ||
  rules.worktreeOnDelete ||
  rules.worktreeUnchanged;

function anyWorktreePolicy(
  settings: ServerSettings,
  predicate: (rules: WorktreeCleanupRules) => boolean,
): boolean {
  return (
    predicate(resolveWorktreeCleanup(settings, null)) ||
    Object.keys(settings.projectSettingsOverrides).some((projectId) =>
      predicate(resolveWorktreeCleanup(settings, projectId as ProjectId)),
    )
  );
}

function sameProjectWorktreePolicies(left: ServerSettings, right: ServerSettings): boolean {
  return [
    ...new Set([
      ...Object.keys(left.projectSettingsOverrides),
      ...Object.keys(right.projectSettingsOverrides),
    ]),
  ].every((projectId) =>
    Equal.equals(
      left.projectSettingsOverrides[projectId as ProjectId]?.worktreeCleanup,
      right.projectSettingsOverrides[projectId as ProjectId]?.worktreeCleanup,
    ),
  );
}

type LimitRecoverySettings = Pick<
  ServerSettings,
  "autoResumeLimitedThreads" | "snoozeLimitedThreads"
>;

export function storageCleanupThreadIdle(
  thread: OrchestrationV2ThreadShell,
  now: number,
  settings: LimitRecoverySettings,
): boolean {
  return thread.worktreePath !== null && threadIdle(thread, now, settings);
}

function threadIdle(
  thread: OrchestrationV2ThreadShell,
  now: number,
  settings: LimitRecoverySettings,
): boolean {
  return (
    thread.activeRunId === null &&
    (thread.status === "idle" ||
      thread.status === "completed" ||
      thread.status === "interrupted" ||
      thread.status === "failed" ||
      thread.status === "cancelled" ||
      thread.status === "rolled_back") &&
    (thread.pendingBackgroundTasks?.length ?? 0) === 0 &&
    thread.pendingRuntimeRequest === null &&
    !threadHasQueuedTurnStart(thread, now) &&
    !heldForLimitRecovery(thread, now, settings)
  );
}

// A run held for its usage-limit reset has its work still ahead of it, and a
// fresh worktree would otherwise look unchanged and be removed before it runs.
function heldForLimitRecovery(
  thread: OrchestrationV2ThreadShell,
  now: number,
  settings: LimitRecoverySettings,
): boolean {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled"
  )
    return false;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  const recovery = thread.limitRecovery;
  if (recovery?.runId === thread.latestRunId && recovery.resetAt === thread.usageLimitResetAt)
    // An auto-resume holds until its continuation replaces the failed run.
    return recovery.autoResume || (recovery.snooze === true && resetMs > now);
  // The recovery worker arms this failure on a later tick; hold it until then.
  // Like the worker, skip a reset that had already passed when the run ended
  // or that is too overdue to arm.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt) ||
    now - resetMs > MAX_OVERDUE_ARM_MS
  )
    return false;
  return settings.autoResumeLimitedThreads || (settings.snoozeLimitedThreads && resetMs > now);
}

/** PR metadata refreshes must not reset the inactivity clock. */
export function storageCleanupActivityAt(thread: OrchestrationV2ThreadShell): number {
  return Math.max(
    ...[
      thread.createdAt,
      thread.latestUserMessageAt,
      thread.latestRunRequestedAt,
      thread.latestRunStartedAt,
      thread.latestRunCompletedAt,
    ].flatMap((value) => (value == null ? [] : [DateTime.toEpochMillis(value)])),
  );
}

/** Why a checkout whose work never landed stays: only it holds the uncommitted and ignored files. */
function unlandedWorkHold(
  group: ReadonlyArray<OrchestrationV2ThreadShell>,
  ancestors: ReadonlyArray<OrchestrationV2ThreadShell>,
) {
  if (
    [...group, ...ancestors].some(
      (member) => member.settledOverride === "settled" && member.settledReason === "parked",
    )
  )
    return "work is parked";
  // Un-settling drops the parked reason and the activity dates stay old, so until the chat runs
  // again the same files have nothing else keeping them.
  if (
    group.some(
      (member) =>
        member.settledOverride === "active" &&
        member.unsettledAt != null &&
        (member.latestRunRequestedAt == null ||
          DateTime.isLessThan(member.latestRunRequestedAt, member.unsettledAt)),
    )
  )
    return "reopened and not run since";
  return null;
}

function familyMemberSettled(
  member: OrchestrationV2ThreadShell,
  owner: Pick<OrchestrationV2ThreadShell, "id" | "settledAt" | "settledOverride">,
  nativeSubagent = false,
) {
  if (nativeSubagent) {
    if (member.latestRunId !== null || member.latestRunCompletedAt != null) return false;
    if (member.id === owner.id) return false;
    if (member.settledOverride === "settled") return member.settledAt !== null;
    return (
      owner.settledOverride === "settled" &&
      owner.settledAt !== null &&
      member.settledOverride === null &&
      member.autoSettleDisabledAt == null &&
      member.snoozedUntil == null &&
      member.laterAt == null &&
      member.archivedAt === null &&
      storageCleanupActivityAt(member) <= DateTime.toEpochMillis(owner.settledAt) &&
      !DateTime.isGreaterThan(member.updatedAt, owner.settledAt)
    );
  }
  if (member.latestRunCompletedAt == null) return false;
  if (member.settledOverride === "settled")
    return (
      member.settledAt !== null &&
      !DateTime.isLessThan(member.settledAt, member.latestRunCompletedAt)
    );
  // The owner can finish a passive child's completed work. An explicit keep-active choice survives.
  return (
    member.id !== owner.id &&
    owner.settledOverride === "settled" &&
    owner.settledAt !== null &&
    member.settledOverride === null &&
    member.autoSettleDisabledAt == null &&
    member.snoozedUntil == null &&
    member.laterAt == null &&
    member.archivedAt === null &&
    storageCleanupActivityAt(member) <= DateTime.toEpochMillis(owner.settledAt) &&
    !DateTime.isGreaterThan(member.updatedAt, owner.settledAt)
  );
}

function worktreeSettlementChain(
  thread: OrchestrationV2ThreadShell,
  byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
  now: number,
  settings: LimitRecoverySettings,
) {
  const chain = [thread];
  let current = thread;
  while (current.settledAt === null) {
    if (
      current.lineage.relationshipToParent !== "subagent" ||
      current.settledOverride === "active" ||
      current.pinnedAt != null
    )
      return [];
    const parent = byId.get(current.lineage.parentThreadId!);
    if (
      parent === undefined ||
      chain.some((member) => member.id === parent.id) ||
      parent.projectId !== thread.projectId ||
      parent.lineage.rootThreadId !== thread.lineage.rootThreadId ||
      !threadIdle(parent, now, settings)
    )
      return [];
    chain.push(parent);
    current = parent;
  }
  return chain;
}

/** Squash/rebase merges require the merged PR to name this exact head commit. */
export function storageCleanupPullRequestMerged(
  pullRequest: Pick<
    GitManager.GitBranchPullRequest,
    "state" | "headRef" | "baseRef" | "headSha"
  > | null,
  worktree: {
    readonly branch: string;
    readonly defaultBranch: string;
    readonly headSha: string;
    readonly integrated: boolean;
  },
): boolean {
  return (
    pullRequest?.state === "merged" &&
    (worktree.integrated ||
      (pullRequest.headRef === worktree.branch &&
        pullRequest.baseRef === worktree.defaultBranch &&
        pullRequest.headSha === worktree.headSha))
  );
}

export class StorageCleanup extends Context.Service<
  StorageCleanup,
  {
    readonly runNow: Effect.Effect<StorageCleanupReport, ServerSettingsError>;
    readonly latestReport: Effect.Effect<StorageCleanupReport | null>;
    readonly reports: Stream.Stream<StorageCleanupReport | null>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/storageCleanup") {}

const RESULT_CHECK_PAGE_SIZE = 128;
const decodeStoredTaskResult = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.String));

interface TaskResultCandidate {
  readonly id: string;
  readonly threadId: OrchestrationV2ThreadShell["id"];
  readonly spawningRun: string | null;
  readonly delivery: string | null;
  readonly completedAt: string | null;
  readonly canCheckWake: number | null;
  readonly hasRecordedRead: number;
}

// A cancel, Stop, archive, deleted thread, removed wake or answered launch failure disposes a
// delivery by decision, and a Stop or archive also ends a wake already delivered, so those results
// need no reader. Only a result whose spawning run is gone was dropped undecided; it stays held
// until a completed parent run reads it.
const taskRequiresResultCheck = (sql: SqlClient.SqlClient) => sql`
  NOT (
    t.status IN ('completed','failed','cancelled','interrupted')
    AND EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs spawner
      WHERE spawner.run_id = t.run_id AND spawner.thread_id = t.thread_id
        AND ((t.completion_delivery_state = 'disposed'
            AND json_extract(t.payload_json, '$.completionDelivery.state') IS 'disposed')
          OR json_extract(spawner.payload_json, '$.delegatedCompletion.disposition') IN ('stopped','disposed'))
    )
  )
`;

const taskResultCandidate = (sql: SqlClient.SqlClient) => sql`
  t.subagent_id AS id, t.thread_id AS threadId, t.run_id AS spawningRun,
  t.completion_delivery_state AS delivery, t.completed_at AS completedAt,
  ((json_type(t.payload_json, '$.terminalResultObservation.resultFingerprint') IS 'text'
    AND (json_type(t.payload_json, '$.terminalResultObservation.sourceChildRunId') IS NULL
      OR json_extract(t.payload_json, '$.terminalResultObservation.proofVersion') = 2))
    OR json_type(t.payload_json, '$.completionDelivery.resultFingerprint') IS 'text') AS hasRecordedRead,
  (t.status IN ('completed','failed','cancelled','interrupted')
    AND t.completion_delivery_state IN ('acknowledged','delivered')
    AND json_type(t.payload_json, '$.result') = 'text') AS canCheckWake
`;

export const familyDelegateResultConsumed = Effect.fn(
  "StorageCleanup.familyDelegateResultConsumed",
)(function* (
  sql: SqlClient.SqlClient,
  child: OrchestrationV2ThreadShell,
  childRunId: ReleaseRequest["runId"],
) {
  const parentId = child.lineage.parentThreadId;
  const originalTaskId = child.forkedFrom?.type === "node" ? child.forkedFrom.nodeId : null;
  if (parentId === null) return false;
  const [task] = yield* sql<TaskResultCandidate & { needsReader: number }>`
      SELECT ${taskResultCandidate(sql)}, (${taskRequiresResultCheck(sql)}) AS needsReader
      FROM orchestration_v2_projection_runs child_run
      JOIN orchestration_v2_projection_subagents t
        ON t.subagent_id = coalesce(json_extract(child_run.payload_json, '$.delegatedTaskId'), ${originalTaskId})
      WHERE child_run.run_id = ${childRunId} AND child_run.thread_id = ${child.id} AND child_run.status = 'completed'
        AND t.thread_id = ${parentId} AND t.child_thread_id = child_run.thread_id
        AND t.origin = 'app_owned' AND t.status = 'completed' AND child_run.completed_at <= t.completed_at
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_context_transfers result
          WHERE result.source_thread_id = child_run.thread_id AND result.target_thread_id = t.thread_id
            AND result.type = 'subagent_result' AND result.status = 'consumed'
            AND result.target_run_id = t.run_id
            AND json_extract(result.payload_json, '$.sourcePoint.runId') = child_run.run_id
            AND (result.context_transfer_id = (${sql.literal(publicationTransferIdSql)})
              -- Without publication times, the original run and its sole transfer must be the only possible source.
              OR (json_type(result.payload_json,'$.createdAt') IS NULL AND json_type(result.payload_json,'$.consumedAt') IS NULL
                AND coalesce(json_extract(result.payload_json,'$.sourcePoint.threadId'), child_run.thread_id)=child_run.thread_id
                AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs sibling
                  WHERE sibling.thread_id=child_run.thread_id AND sibling.run_id!=child_run.run_id
                    AND (json_extract(sibling.payload_json,'$.delegatedTaskId') IS NULL
                      OR json_extract(sibling.payload_json,'$.delegatedTaskId')=t.subagent_id))
                AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_context_transfers other
                  WHERE other.target_run_id=t.run_id AND other.source_thread_id=child_run.thread_id
                    AND other.target_thread_id=t.thread_id AND other.type='subagent_result'
                    AND other.context_transfer_id!=result.context_transfer_id)))
        )
    `.pipe(NodeSqliteClient.readOnly);
  return (
    task !== undefined && (!task.needsReader || (yield* taskWakeConsumed(sql, task, childRunId)))
  );
});

const taskWakeConsumed = Effect.fn("StorageCleanup.taskWakeConsumed")(function* (
  sql: SqlClient.SqlClient,
  task: TaskResultCandidate,
  childRunId: ReleaseRequest["runId"] | null = null,
) {
  if (task.hasRecordedRead && (task.delivery === "acknowledged" || task.delivery === "disposed")) {
    const reads = yield* sql<{ result_json: string; fingerprint: string }>`
      ${sql.literal(recordedTaskReadsSql)} AND t.subagent_id = ${task.id} AND t.thread_id = ${task.threadId}
        AND t.completion_delivery_state = json_extract(t.payload_json,'$.completionDelivery.state')
        AND observer.status = 'completed'
        AND (${childRunId} IS NULL OR source_child_run_id IS NULL OR source_child_run_id = ${childRunId})
    `.pipe(NodeSqliteClient.readOnly);
    const first = reads[0];
    if (first) {
      const digest = resultFingerprint(yield* decodeStoredTaskResult(first.result_json));
      if (reads.some((read) => read.fingerprint === digest)) return true;
    }
  }
  if (task.delivery === "acknowledged" || task.delivery === "disposed") {
    const rows = yield* sql`SELECT 1 FROM orchestration_v2_projection_subagents t
      WHERE t.subagent_id = ${task.id} AND t.thread_id = ${task.threadId}
        AND t.completion_delivery_state = json_extract(t.payload_json,'$.completionDelivery.state')
        AND EXISTS (SELECT 1 FROM (${sql.literal(provenTaskResultReadsSql)})
          WHERE reader_status = 'completed'
            AND (${childRunId} IS NULL OR source_child_run_id IS NULL OR source_child_run_id = ${childRunId}))
      LIMIT 1`.pipe(NodeSqliteClient.readOnly);
    if (rows.length !== 0) return true;
  }
  if (!task.canCheckWake) return false;
  let after = "";
  let soleWake = false;
  for (;;) {
    const wakes = yield* sql<{
      messageId: string;
      text: string | null;
      taskIds: string;
      taskCount: number;
      status: string;
      primaryInput: number;
      afterPublication: number;
    }>`
        SELECT m.message_id AS messageId, json_extract(m.payload_json, '$.text') AS text,
          json_extract(m.payload_json, '$.delegatedCompletion.taskIds') AS taskIds,
          json_array_length(m.payload_json, '$.delegatedCompletion.taskIds') AS taskCount,
          consumer.status, (json_extract(consumer.payload_json, '$.userMessageId') = m.message_id) AS primaryInput,
          (${childRunId} IS NULL OR m.created_at >= ${task.completedAt}) AS afterPublication
        FROM orchestration_v2_projection_messages m
        JOIN orchestration_v2_projection_runs consumer ON consumer.run_id = m.run_id
        WHERE m.thread_id = ${task.threadId} AND m.role = 'user'
          AND m.message_id > ${after}
          AND consumer.thread_id = m.thread_id AND consumer.status != 'cancelled'
          AND json_extract(m.payload_json, '$.createdBy') = 'agent'
          AND json_extract(m.payload_json, '$.creationSource') = 'server'
          AND json_extract(m.payload_json, '$.delegatedCompletion.parentRunId') = ${task.spawningRun}
          AND EXISTS (SELECT 1 FROM json_each(m.payload_json, '$.delegatedCompletion.taskIds') WHERE value = ${task.id})
        ORDER BY m.message_id LIMIT ${RESULT_CHECK_PAGE_SIZE}
      `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
    if (after === "") soleWake = wakes.length === 1;
    for (const wake of wakes) {
      // A live steer is not the run's primary input. Only an accepted steer or a non-cancelled
      // wake run marks the task delivered, so a sole such message identifies its consumer.
      if (
        !wake.afterPublication ||
        wake.status !== "completed" ||
        (!wake.primaryInput && (task.delivery !== "delivered" || !soleWake))
      )
        continue;
      // A batched wake can contain the whole result for one task and only a read instruction for another.
      const members = yield* sql<{
        id: string;
        status: string;
        title: string | null;
        result: string | null;
        command: string | null;
      }>`
          SELECT t.subagent_id AS id, t.status, json_extract(t.payload_json, '$.title') AS title,
            json_extract(t.payload_json, '$.result') AS result, json_extract(t.payload_json, '$.command') AS command
          FROM json_each(${wake.taskIds}) member
          JOIN orchestration_v2_projection_subagents t ON t.subagent_id = member.value
          WHERE t.thread_id = ${task.threadId} AND t.run_id = ${task.spawningRun}
          ORDER BY member.key
        `.pipe(NodeSqliteClient.readOnly);
      if (members.length !== wake.taskCount) continue;
      const inline = new Set<string>();
      const text = Orchestrator.delegatedCompletionWakeDetail(
        members.map((member) => member.id),
        members,
        inline,
      );
      if (text === wake.text && inline.has(task.id)) return true;
      // Migration 091 compacted structured IDs but left the original notification text intact.
      const member = members[0];
      if (
        !wake.primaryInput ||
        task.delivery !== "delivered" ||
        !soleWake ||
        members.length !== 1 ||
        member?.id !== task.id
      )
        continue;
      if (wake.text === null) continue;
      const displayedId = /^(?:Delegated task|Command) (node:\S+) /.exec(wake.text)?.[1];
      if (!displayedId || displayedId === task.id || compactLegacyId(displayedId) !== task.id)
        continue;
      const originalText = Orchestrator.delegatedCompletionWakeDetail(
        [displayedId],
        [{ ...member, id: displayedId }],
        inline,
      );
      if (originalText === wake.text && inline.has(displayedId)) return true;
    }
    if (wakes.length < RESULT_CHECK_PAGE_SIZE) return false;
    after = wakes.at(-1)!.messageId;
  }
});

/** Every app-owned result belongs to its parent, including commands with no child thread. */
const ownerTaskResultsConsumed = Effect.fn("StorageCleanup.ownerTaskResultsConsumed")(function* (
  sql: SqlClient.SqlClient,
  parentId: OrchestrationV2ThreadShell["id"],
) {
  let after = "";
  for (;;) {
    const tasks = yield* sql<TaskResultCandidate>`
      SELECT ${taskResultCandidate(sql)}
      FROM orchestration_v2_projection_subagents t
      WHERE t.thread_id = ${parentId} AND t.subagent_id > ${after}
        AND t.origin = 'app_owned' AND ${taskRequiresResultCheck(sql)}
      ORDER BY t.subagent_id LIMIT ${RESULT_CHECK_PAGE_SIZE}
    `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
    for (const task of tasks) {
      if (!(yield* taskWakeConsumed(sql, task))) return false;
    }
    if (tasks.length < RESULT_CHECK_PAGE_SIZE) return true;
    after = tasks.at(-1)!.id;
  }
});

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* Settings.ServerSettingsService;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const gitManager = yield* GitManager.GitManager;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const reconcileBranch = yield* WorktreeBranchSync.makeReconcile;
  const terminals = yield* TerminalManager.TerminalManager;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const liveTerminals = new Map<string, Map<string, TerminalSummary>>();
  const orphanSizes = new Map<string, number | null>();
  const noteTerminal = (terminal: TerminalSummary) => {
    const threadTerminals =
      liveTerminals.get(terminal.threadId) ?? new Map<string, TerminalSummary>();
    threadTerminals.set(terminal.terminalId, terminal);
    liveTerminals.set(terminal.threadId, threadTerminals);
  };

  const isWindows = yield* HostProcess.isWindows;
  const realWorkspacePath: (
    target: string,
  ) => Effect.Effect<string, PlatformError | WorkspaceLeasePathError> = isWindows
    ? existingWorkspacePath
    : fs.realPath;
  const pathKey = (target: string) => {
    const resolved = path.resolve(target);
    return isWindows ? resolved.toLowerCase() : resolved;
  };
  const inside = (root: string, target: string) => {
    const relative = path.relative(pathKey(root), pathKey(target));
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };
  // Untraced like the other per-row helpers: a span for each filled the server trace.
  const usesReleasePath = Effect.fnUntraced(function* (root: string, candidate: string) {
    const cwd = path.resolve(candidate);
    if (pathKey(cwd) === pathKey(root) || inside(root, cwd)) return true;
    const real = yield* observedCheckoutPath(cwd);
    return real !== null && (pathKey(real) === pathKey(root) || inside(root, real));
  });
  // Git may store a symlinked ancestor. A symlink at the checkout itself is never an owner binding.
  const sameReleaseCheckout = (stored: string, canonical: string) => {
    if (!path.isAbsolute(stored) || path.resolve(stored) !== stored) return Effect.succeed(false);
    if (stored === canonical) return Effect.succeed(true);
    const leaf = path.basename(stored);
    if (leaf !== path.basename(canonical)) return Effect.succeed(false);
    return releaseReceiptPath(stored).pipe(
      Effect.map((checkout) => checkout === canonical),
      Effect.orElseSucceed(() => false),
    );
  };
  // pnpm imports packages by clone or reflink when its store shares a device
  // with the worktree. Those files have one link but share blocks with the
  // store, so removing them frees almost nothing. A store on another device
  // forces real copies, which still count.
  const sharedPnpmVirtualStore = Effect.fnUntraced(
    function* (root: string) {
      const nodeModules = path.join(root, "node_modules");
      const text = yield* fs.readFileString(path.join(nodeModules, ".modules.yaml"));
      const manifest = yield* decodePnpmModulesManifest(
        yield* Effect.try({
          try: () => parseYaml(text),
          catch: (cause) => new PnpmModulesManifestParseError({ cause }),
        }),
      );
      // An agent can write this manifest, and statting a network path makes
      // Windows sign in to its host with the user's NTLM credentials.
      if (isNetworkPath(manifest.storeDir) || isNetworkPath(manifest.virtualStoreDir ?? "")) {
        return null;
      }
      const virtualStore = path.resolve(nodeModules, manifest.virtualStoreDir ?? ".pnpm");
      const [store, virtual] = yield* Effect.all([
        fs.stat(manifest.storeDir),
        fs.stat(virtualStore),
      ]);
      return store.dev === virtual.dev ? virtualStore : null;
    },
    Effect.orElseSucceed(() => null),
  );

  const measureWorktree = Effect.fn("storageCleanup.measureWorktree")(
    function* (
      worktreePath: string,
      inspectRepositories: boolean | "plain-folder" = false,
      measureBytes = true,
    ) {
      const root = yield* fs.realPath(worktreePath);
      const skipped = measureBytes ? yield* sharedPnpmVirtualStore(root) : null;
      const incomplete = { bytes: null, reason: "worktree could not be fully inspected" };
      // A plain folder is not a checkout, so a repository at its root counts like one below it.
      const repositories = new Set(inspectRepositories === "plain-folder" ? [] : [pathKey(root)]);
      const moduleStores: string[] = [];
      if (inspectRepositories === true && (yield* fs.exists(path.join(root, ".gitmodules")))) {
        const submodules = yield* git.execute({
          operation: "StorageCleanup.nestedRepositories",
          cwd: root,
          args: [
            "submodule",
            "foreach",
            "--recursive",
            "--quiet",
            'printf "%s\\0" "$toplevel/$sm_path"',
          ],
          maxOutputBytes: 64 * 1024,
        });
        if (submodules.stdoutTruncated || submodules.stderrTruncated) return incomplete;
        for (const submodule of submodules.stdout.split("\0").filter(Boolean)) {
          repositories.add(pathKey(path.resolve(submodule)));
          repositories.add(pathKey(path.resolve(submodule, ".git")));
          moduleStores.push(pathKey(path.resolve(submodule, ".git", "modules")));
        }
      }
      // Git status omits ignored repositories, and worktree remove deletes them.
      // Registered submodules have their own recursive safety checks.
      const isNestedRepository = (target: string, names: ReadonlyArray<string>) => {
        const key = pathKey(target);
        if (
          repositories.has(key) ||
          moduleStores.some((store) => key === store || inside(store, key))
        )
          return false;
        const markers = new Set(names.map((name) => name.toLowerCase()));
        return (
          markers.has(".git") ||
          (markers.has("head") && markers.has("objects") && markers.has("refs"))
        );
      };
      // A gitfile whose target is missing holds no repository data. An unreadable one counts.
      // Parsed and joined as Git does: only trailing CR/LF is stripped, and `..` is left to the
      // kernel so a symlinked parent resolves the same way.
      const isDanglingGitfile = Effect.fn("storageCleanup.isDanglingGitfile")(
        function* (directory: string, name: string) {
          const gitPath = path.join(directory, name);
          if ((yield* fs.lstat(gitPath)).type !== "File") return false;
          const contents = (yield* fs.readFileString(gitPath)).replace(/[\r\n]+$/u, "");
          if (!contents.startsWith("gitdir: ") || contents.length === 8) return false;
          const gitDir = contents.slice(8);
          // Statting a network path makes Windows sign in to its host with the user's credentials.
          if (isNetworkPath(gitDir)) return false;
          return !(yield* fs.exists(path.isAbsolute(gitDir) ? gitDir : `${directory}/${gitDir}`));
        },
        Effect.orElseSucceed(() => false),
      );
      const pending = [root];
      let entries = 1;
      let bytes = 0;
      while (pending.length > 0) {
        const inspected = yield* Effect.forEach(
          pending.splice(-8),
          // Untraced: this runs once per entry, and a worktree can hold millions.
          Effect.fnUntraced(function* (target) {
            const empty = { target, bytes: 0, names: [], children: [] };
            const inStore = skipped !== null && (target === skipped || inside(skipped, target));
            if (inStore && !inspectRepositories) return empty;
            const stat = yield* fs.lstat(target);
            if (stat.type === "SymbolicLink") return empty;
            if ((yield* fs.realPath(target)) !== target) return null;
            if (stat.type === "Directory") {
              // Sizes are skipped for the store and when the caller wants no byte count.
              if (!inStore && measureBytes) {
                const names = yield* fs.readDirectory(target);
                return { target, bytes: 0, names, children: names };
              }
              // Only walk directories: file types come with the entries, with no stat per file.
              const dirents = yield* Effect.tryPromise({
                try: () => NodeFSP.readdir(target, { withFileTypes: true }),
                catch: (cause) => new WorktreeDirectoryReadError({ cause }),
              });
              return {
                target,
                bytes: 0,
                names: dirents.map((entry) => entry.name),
                children: dirents.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
              };
            }
            // Removing a shared hardlink leaves its blocks allocated.
            if (stat.type !== "File" || Option.getOrElse(stat.nlink, () => 1n) !== 1n) return empty;
            const bytes = Option.match(stat.blocks, {
              onNone: () => Number(stat.size),
              // Node reports zero blocks for every file on Windows.
              onSome: (blocks) =>
                isWindows && blocks === 0n ? Number(stat.size) : Number(blocks * 512n),
            });
            return { ...empty, bytes };
          }, Effect.timeout("30 seconds")),
          { concurrency: "unbounded" },
        );
        for (const result of inspected) {
          if (result === null) return incomplete;
          if (
            isWindows &&
            inspectRepositories &&
            !measureBytes &&
            pathKey(result.target) === pathKey(path.join(root, ".t3")) &&
            result.names.some((name) => name.toLowerCase() === setupStageName)
          )
            return { bytes: null, reason: "worktree has a preserved setup stage" };
          if (inspectRepositories && isNestedRepository(result.target, result.names)) {
            const names = yield* Effect.filter(result.names, (name) =>
              name.toLowerCase() === ".git"
                ? Effect.map(isDanglingGitfile(result.target, name), (dangling) => !dangling)
                : Effect.succeed(true),
            );
            if (isNestedRepository(result.target, names))
              return { bytes: null, reason: "contains a nested Git repository" };
          }
          bytes += result.bytes;
          entries += result.names.length;
          if (entries > 2_000_000) return incomplete;
          for (const name of result.children) {
            const child = path.join(result.target, name);
            if (!inside(root, child)) return incomplete;
            pending.push(child);
          }
        }
      }
      return { bytes: measureBytes ? bytes : null, reason: null };
    },
    // No time limit: the entry cap bounds the walk, and a removal that timed out would
    // repeat the whole walk on every sweep without ever deleting the worktree.
    Effect.orElseSucceed(() => ({ bytes: null, reason: "worktree could not be fully inspected" })),
  );
  // For walks under a workspace lease, which provider startup waits on, or repeated under one.
  const measureWorktreeBounded = (...args: Parameters<typeof measureWorktree>) =>
    measureWorktree(...args).pipe(
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () =>
          Effect.succeed({ bytes: null, reason: "worktree could not be fully inspected" }),
      }),
    );

  // Large snapshots take seconds; use the reader worker instead of blocking the event loop.
  const readThreads = Effect.fn("StorageCleanup.readThreads")(function* () {
    const snapshot = yield* projections
      .getShellSnapshot()
      .pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
    const projects = yield* projectStore.listShells();
    return { projects, threads: [...snapshot.threads, ...snapshot.archivedThreads] };
  });

  const containsProjectRoot = Effect.fn("StorageCleanup.containsProjectRoot")(function* (
    worktreePaths: ReadonlyArray<string>,
    projects: ReadonlyArray<{ readonly workspaceRoot: string }>,
  ) {
    const contains = (projectPath: string) =>
      worktreePaths.some(
        (worktreePath) =>
          pathKey(projectPath) === pathKey(worktreePath) || inside(worktreePath, projectPath),
      );
    for (const project of projects) {
      const projectPath = path.resolve(project.workspaceRoot);
      if (contains(projectPath)) return true;
      const realPath = yield* realWorkspacePath(projectPath).pipe(
        Effect.orElseSucceed(() => projectPath),
      );
      if (contains(realPath)) return true;
    }
    return false;
  });

  const reportOrphanWorktrees = Effect.fn("StorageCleanup.reportOrphanWorktrees")(function* (
    roots: ReadonlyArray<string>,
    projects: ReadonlyArray<{ readonly workspaceRoot: string }>,
    entries: StorageCleanupReportEntry[],
    scratchRoot: string | null,
    trigger: StorageCleanupReport["trigger"],
  ) {
    const rows = yield* sql<{ worktreePath: string }>`
      SELECT DISTINCT json_extract(payload_json, '$.worktreePath') AS "worktreePath"
      FROM orchestration_v2_projection_threads
      WHERE json_extract(payload_json, '$.worktreePath') IS NOT NULL
    `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
    const referenced = new Set<string>();
    for (const row of rows) {
      const resolved = path.resolve(row.worktreePath);
      referenced.add(pathKey(resolved));
      referenced.add(
        pathKey(yield* realWorkspacePath(resolved).pipe(Effect.orElseSucceed(() => resolved))),
      );
    }
    const referencedAncestors = new Set<string>();
    for (let ancestor of referenced) {
      while (roots.some((root) => inside(root, ancestor))) {
        ancestor = pathKey(path.dirname(ancestor));
        referencedAncestors.add(ancestor);
      }
    }
    const projectRoots = (yield* Effect.forEach(
      yield* Effect.filter(projects, (project) =>
        fs.exists(path.resolve(project.workspaceRoot)).pipe(Effect.orElseSucceed(() => true)),
      ),
      (project) => {
        const resolved = path.resolve(project.workspaceRoot);
        return realWorkspacePath(resolved).pipe(
          Effect.orElseSucceed(() => resolved),
          Effect.map((realPath) => [resolved, realPath]),
        );
      },
    )).flat();
    const inProject = (target: string, managedRoot: string) =>
      projectRoots.some(
        (root) =>
          !inside(root, managedRoot) && (pathKey(root) === pathKey(target) || inside(root, target)),
      );
    // The scratch root is itself a project, so its folders skip the project check.
    const directories = Effect.fnUntraced(function* (parent: string, managedRoot: string | null) {
      const skipped = (target: string) => managedRoot !== null && inProject(target, managedRoot);
      if (skipped(parent)) return [];
      const result: string[] = [];
      for (const name of yield* fs.readDirectory(parent).pipe(Effect.orElseSucceed(() => []))) {
        const target = path.join(parent, name);
        if (!inside(parent, target) || skipped(target)) continue;
        const directory = yield* Effect.gen(function* () {
          if (pathKey(yield* realWorkspacePath(target)) !== pathKey(target)) return false;
          return (yield* fs.stat(target)).type === "Directory";
        }).pipe(Effect.orElseSucceed(() => false));
        if (directory) result.push(target);
      }
      return result;
    });
    const now = yield* Clock.currentTimeMillis;
    const reported = new Map<string, { path: string; reason: string }>();
    const report = Effect.fnUntraced(
      function* (worktreePath: string, scratch = false) {
        const key = pathKey(worktreePath);
        if (
          reported.has(key) ||
          referenced.has(key) ||
          referencedAncestors.has(key) ||
          projectRoots.some((root) => pathKey(root) === key || inside(worktreePath, root))
        )
          return;
        const modified = Option.getOrNull((yield* fs.stat(worktreePath)).mtime);
        if (modified !== null && modified.getTime() > now - ORPHAN_WORKTREE_GRACE_MS) return;
        const gitPath = path.join(worktreePath, ".git");
        const linked = (yield* fs.exists(gitPath)) && (yield* isLinkedWorktree(worktreePath));
        reported.set(key, {
          path: worktreePath,
          reason: linked
            ? "No thread uses this worktree"
            : scratch
              ? "No thread uses this folder"
              : "No thread uses this folder, and it isn't a git worktree",
        });
      },
      Effect.orElseSucceed(() => undefined),
    );
    // Linked worktrees can sit deeper inside a plain folder, like <repository>/replay/<n>. Ask
    // the projects' Git for them rather than walking folders that may hold large non-git trees.
    let registered: ReadonlyArray<string> | undefined;
    const nestedWorktrees = Effect.fnUntraced(function* (folder: string, managedRoot: string) {
      if (yield* fs.exists(path.join(folder, ".git"))) return [];
      registered ??= (yield* Effect.forEach(new Set(projectRoots), (root) =>
        git.listWorktreePaths(root).pipe(Effect.orElseSucceed((): string[] => [])),
      )).flat();
      // Locked registrations outlive their directory, whose path may since hold something else.
      return yield* Effect.filter(
        registered.filter(
          (worktree) => inside(folder, worktree) && !inProject(worktree, managedRoot),
        ),
        (worktree) =>
          Effect.gen(function* () {
            if (pathKey(yield* fs.realPath(worktree)) !== pathKey(worktree)) return false;
            return yield* isLinkedWorktree(worktree);
          }).pipe(Effect.orElseSucceed(() => false)),
      );
    });
    for (const root of roots) {
      // Worktrees can be <root>/<repository>/<branch> or explicitly <root>/<name>.
      for (const projectDirectory of yield* directories(root, root)) {
        yield* Effect.gen(function* () {
          if (referenced.has(pathKey(projectDirectory))) return;
          const gitPath = path.join(projectDirectory, ".git");
          if (yield* fs.exists(gitPath)) {
            if (yield* isLinkedWorktree(projectDirectory)) yield* report(projectDirectory);
            return;
          }
          for (const worktreePath of yield* directories(projectDirectory, root)) {
            const nested = yield* nestedWorktrees(worktreePath, root);
            for (const target of nested.length > 0 ? nested : [worktreePath]) yield* report(target);
          }
        }).pipe(Effect.orElseSucceed(() => undefined));
      }
    }
    if (scratchRoot !== null)
      for (const folder of yield* directories(scratchRoot, null)) yield* report(folder, true);

    // Discovery runs git probes, so the measurement budget starts after it.
    const measurementDeadline = (yield* Clock.currentTimeMillis) + 30_000;
    // Give the first new folder a full walk so every sweep can make progress.
    let firstMeasurement = true;
    const refresh = trigger === "manual" ? [...orphanSizes] : [];
    for (const [key, { path }] of reported) {
      if (orphanSizes.has(key)) continue;
      const remaining = measurementDeadline - (yield* Clock.currentTimeMillis);
      if (!firstMeasurement && remaining <= 0) break;
      const measured = yield* firstMeasurement
        ? measureWorktreeBounded(path).pipe(Effect.asSome)
        : measureWorktree(path).pipe(Effect.timeoutOption(remaining));
      firstMeasurement = false;
      if (Option.isSome(measured)) orphanSizes.set(key, measured.value.bytes);
    }
    for (const [key, bytes] of refresh) {
      const orphan = reported.get(key);
      if (orphan === undefined || bytes === null) continue;
      const remaining = measurementDeadline - (yield* Clock.currentTimeMillis);
      if (remaining <= 0) break;
      const measured = yield* measureWorktree(orphan.path).pipe(Effect.timeoutOption(remaining));
      // A slow or failed refresh moves to the end too, so it cannot starve the next orphan.
      orphanSizes.delete(key);
      orphanSizes.set(key, Option.getOrUndefined(measured)?.bytes ?? bytes);
    }
    for (const [key, orphan] of reported) {
      entries.push({
        ...orphan,
        kind: "worktree",
        outcome: "kept",
        projectPath: null,
        threadId: null,
        threadTitle: null,
        bytes: orphanSizes.get(key) ?? null,
        files: null,
      });
    }
    for (const key of orphanSizes.keys()) {
      if (!reported.has(key)) orphanSizes.delete(key);
    }
  });

  // Use two small Git reads: statusDetailsLocal also diffs and counts for every worktree.
  const branchChanged = Effect.fn("StorageCleanup.branchChanged")(function* (
    cwd: string,
    branch: string | null,
  ) {
    const failure = (detail: string) =>
      new GitCommandError({
        operation: "StorageCleanup.branchChanged",
        command: "git",
        cwd,
        detail,
      });
    // Return null for missing/non-repository cwd; force untranslated git diagnostics for matching.
    const read = Effect.fnUntraced(function* (args: string[], allowedExitCode?: number) {
      const result = yield* git
        .execute({
          operation: "StorageCleanup.branchChanged",
          cwd,
          args,
          env: { LC_ALL: "C" },
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.flatMap(fs.exists(cwd), (exists) =>
              exists ? Effect.fail(error) : Effect.succeed(null),
            ),
          ),
        );
      if (result === null) return null;
      if (result.exitCode === 0 || result.exitCode === allowedExitCode) return result;
      if (isNonRepositoryGitStderr(result.stderr)) return null;
      return yield* failure(gitErrorLines(result.stderr) || "command failed");
    });
    const index = yield* read(["rev-parse", "--git-path", "index"]);
    if (index === null) return true;
    const indexPath = path.resolve(cwd, gitOutputLine(index.stdout));
    // A new checkout's background index refresh briefly holds this lock; only Git's own counts.
    yield* git.awaitWorktreeIndexRefresh(path.dirname(indexPath));
    if (yield* fs.exists(`${indexPath}.lock`))
      return yield* failure(
        "Git index is locked. Status will resume when the index lock is removed.",
      );
    // Detached HEAD exits 1; full refs avoid shortening when a tag shares the branch name.
    const head = yield* read(["symbolic-ref", "--quiet", "HEAD"], 1);
    if (head === null) return true;
    // Removal keeps branches but drops a detached HEAD, so only commits held elsewhere are safe.
    if (head.exitCode !== 0) {
      // A paused rebase, merge or bisect would lose its progress (and any autostash) on removal.
      const operations = yield* read([
        "rev-parse",
        "--git-path",
        "rebase-merge",
        "--git-path",
        "rebase-apply",
        "--git-path",
        "MERGE_HEAD",
        "--git-path",
        "MERGE_AUTOSTASH",
        "--git-path",
        "BISECT_LOG",
      ]);
      if (operations === null) return true;
      for (const state of operations.stdout.trim().split(/\r?\n/)) {
        if (yield* fs.exists(path.resolve(cwd, state))) return true;
      }
      const unreachable = yield* read([
        "rev-list",
        "--max-count=1",
        "HEAD",
        "--not",
        "--branches",
        "--remotes",
      ]);
      return unreachable === null || unreachable.stdout.trim() !== "";
    }
    const ref = gitOutputLine(head.stdout);
    const name = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
    return name !== branch;
  });

  // Nothing watches an idle worktree, so its threads still record the branch it left.
  // Record the checked-out one so the next sweep can apply the rules to it.
  const followBranch = Effect.fn("StorageCleanup.followBranch")(
    function* (worktreePath: string) {
      const cwd = yield* fs.realPath(worktreePath);
      yield* reconcileBranch({ cwd, refName: yield* gitWorkflow.currentBranch(cwd) });
    },
    (effect, worktreePath) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to reconcile worktree branch", { cwd: worktreePath, cause }),
        ),
      ),
  );

  // Git status and non-forced worktree removal both skip assume-unchanged and skip-worktree files.
  const hiddenTrackedChange = Effect.fn("StorageCleanup.hiddenTrackedChange")(function* (
    cwd: string,
  ) {
    const inspect = (args: string[], stdin?: string) =>
      git.execute({
        operation: "StorageCleanup.hiddenTrackedChanges",
        cwd,
        args,
        ...(stdin === undefined ? {} : { stdin }),
        maxOutputBytes: 1024 * 1024,
      });
    const sparse = yield* inspect([
      "config",
      "--type=bool",
      "--default=false",
      "core.sparseCheckout",
    ]);
    // Sparse checkouts flag every file outside the cone; Git 2.37+ unflags those it finds on disk.
    const hiddenTag = sparse.stdout.trim() === "true" ? /^[a-z]$/ : /^(?:S|[a-z])$/;
    const flagged: Array<{ readonly mode: string; readonly id: string; readonly file: string }> =
      [];
    let overflow = false;
    yield* git.execute({
      operation: "StorageCleanup.hiddenTrackedChanges",
      cwd,
      args: ["-c", "core.quotePath=false", "ls-files", "-s", "-v"],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
      keepLineCallbacksAfterTruncation: true,
      progress: {
        onStdoutLine: (line) =>
          Effect.sync(() => {
            const match = /^(\S) (\d+) ([0-9a-f]+) \d\t(.*)$/s.exec(line);
            if (match === null || !hiddenTag.test(match[1]!) || match[2] === "160000") return;
            if (flagged.length < 10_000)
              flagged.push({ mode: match[2]!, id: match[3]!, file: match[4]! });
            else overflow = true;
          }),
      },
    });
    if (overflow) return "hidden tracked files exceed the inspection limit";
    const reason = (file: string) => `has uncommitted changes hidden from git status (${file})`;
    // Quoted names (control characters, quotes, backslashes) and names that are not valid UTF-8
    // decode to text that is not the path on disk.
    const unreadable = flagged.find(({ file }) => file.startsWith('"') || file.includes("\uFFFD"));
    if (unreadable !== undefined) return reason(unreadable.file);
    const onDisk = yield* Effect.forEach(
      flagged,
      (entry) => {
        const file = path.join(cwd, entry.file);
        return fs.readLink(file).pipe(
          Effect.map((target) => ({ ...entry, type: "SymbolicLink", target })),
          Effect.catchIf(
            (error) => errorCode(error) === "EINVAL",
            () => fs.stat(file).pipe(Effect.map((info) => ({ ...entry, type: info.type }))),
          ),
          Effect.catchIf(
            (error) => errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR",
            () => Effect.succeed(null),
          ),
        );
      },
      { concurrency: 16 },
    );
    const files: Array<{ readonly id: string; readonly file: string }> = [];
    // Without core.symlinks a tracked link is a regular file holding its target, compared unfiltered.
    const linkFiles: typeof files = [];
    for (const entry of onDisk) {
      if (entry === null) continue;
      if (entry.type === "File") (entry.mode === "120000" ? linkFiles : files).push(entry);
      else if (!("target" in entry) || entry.mode !== "120000") return reason(entry.file);
      // Hashing a link's path would hash the file it points to.
      else if (
        (yield* inspect(["hash-object", "--stdin"], entry.target)).stdout.trim() !== entry.id
      )
        return reason(entry.file);
    }
    const hashPaths = (entries: ReadonlyArray<{ readonly file: string }>, flags: string[]) =>
      entries.length === 0
        ? Effect.succeed([])
        : inspect(
            ["hash-object", ...flags, "--stdin-paths"],
            entries.map(({ file }) => `${file}\n`).join(""),
          ).pipe(Effect.map((result) => result.stdout.split("\n")));
    const worktreeIds = yield* hashPaths(files, []);
    const linkIds = yield* hashPaths(linkFiles, ["--no-filters"]);
    const changed =
      files.find(({ id }, i) => worktreeIds[i] !== id) ??
      linkFiles.find(({ id }, i) => linkIds[i] !== id);
    return changed === undefined ? null : reason(changed.file);
  });

  // A worktree can outlive its project moving to another clone. Git removes a
  // worktree through the repository that registered it, not through the
  // project's current checkout, so resolve the owning repository first.
  const worktreeRepository = Effect.fn("StorageCleanup.worktreeRepository")(function* (
    worktreePath: string,
  ) {
    const commonDir = yield* git.execute({
      operation: "StorageCleanup.worktreeRepository",
      cwd: worktreePath,
      args: ["rev-parse", "--git-common-dir"],
    });
    const resolved = path.resolve(worktreePath, commonDir.stdout.trim());
    return path.basename(resolved) === ".git" ? path.dirname(resolved) : resolved;
  });

  const localChangesReason = Effect.fn("StorageCleanup.localChangesReason")(function* (
    cwd: string,
    rules: WorktreeCleanupRules,
  ) {
    const status = yield* git.execute({
      operation: "StorageCleanup.localChanges",
      cwd,
      args: [
        "status",
        "--porcelain=v1",
        "-z",
        "--ignore-submodules=none",
        rules.worktreeKeepWhen === "tracked-changes"
          ? "--untracked-files=no"
          : "--untracked-files=all",
      ],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
    });
    if (status.stdoutTruncated) return "local changes exceed the inspection limit";
    const records = status.stdout.split("\0").filter(Boolean);
    let count = 0;
    for (let i = 0; i < records.length; i++) {
      count++;
      if (/^[RC]|^.[RC]/.test(records[i]!)) i++;
    }
    if (count > 0) return `has uncommitted changes (${count} ${count === 1 ? "file" : "files"})`;
    const hidden = yield* hiddenTrackedChange(cwd);
    if (hidden !== null) return hidden;
    if (rules.worktreeKeepWhen !== "any-local-files") return null;
    const ignored = yield* git.execute({
      operation: "StorageCleanup.ignoredFiles",
      cwd,
      args: ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
    });
    if (ignored.stdoutTruncated) return "ignored files exceed the inspection limit";
    const file = ignored.stdout
      .split("\0")
      .find((entry) => entry !== "" && !/(^|\/)node_modules\/$/.test(entry));
    return file === undefined ? null : `has ignored files (${file})`;
  });

  // Git recreates none of this from a remote: it only exists in the embedded repository.
  const RECREATABLE_GIT_ENTRIES = new Set([
    "HEAD",
    "config",
    "description",
    "hooks",
    "info",
    "objects",
    "refs",
    "packed-refs",
    "logs",
    "index",
    "modules",
    "ORIG_HEAD",
    "FETCH_HEAD",
    "COMMIT_EDITMSG",
    "shallow",
    "gitdir",
    "commondir",
    "worktrees",
  ]);
  const RECREATABLE_CONFIG_KEY =
    /^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|worktree|ignorecase|precomposeunicode|symlinks)|remote\.[^.\n]+\.(url|fetch)|branch\..+\.(remote|merge)|submodule\..+\.(url|active)|user\.(name|email))$/;

  const localAdministrationReason = Effect.fn("StorageCleanup.localAdministrationReason")(
    function* (directory: string) {
      const reason = (what: string) => `submodule repository has local ${what}`;
      for (const name of yield* fs.readDirectory(directory))
        if (!RECREATABLE_GIT_ENTRIES.has(name)) return reason(`file (${name})`);
      const config = yield* git.execute({
        operation: "StorageCleanup.submoduleConfig",
        cwd: directory,
        args: ["config", "--file", path.join(directory, "config"), "--list", "--name-only", "-z"],
        maxOutputBytes: 64 * 1024,
      });
      if (config.stdoutTruncated) return "submodule inspection exceeded the limit";
      const key = config.stdout
        .split("\0")
        .find((entry) => entry !== "" && !RECREATABLE_CONFIG_KEY.test(entry));
      if (key !== undefined) return reason(`configuration (${key})`);
      const info = path.join(directory, "info");
      if (yield* fs.exists(info)) {
        for (const name of yield* fs.readDirectory(info)) {
          if (name !== "exclude") return reason(`file (info/${name})`);
          const rules = yield* fs.readFileString(path.join(info, name));
          if (rules.split(/\r?\n/).some((line) => line.trim() !== "" && !line.startsWith("#")))
            return reason("exclude rules");
        }
      }
      const hooks = path.join(directory, "hooks");
      if (yield* fs.exists(hooks)) {
        const hook = (yield* fs.readDirectory(hooks)).find((name) => !name.endsWith(".sample"));
        if (hook !== undefined) return reason(`hook (${hook})`);
      }
      return null;
    },
  );

  const submoduleRemoval = Effect.fn("StorageCleanup.submoduleRemoval")(
    function* (cwd: string, rules: WorktreeCleanupRules) {
      const inspect = (args: string[], maxOutputBytes = 64 * 1024) =>
        git.execute({
          operation: "StorageCleanup.submodules",
          cwd,
          args,
          maxOutputBytes,
        });
      const admin = yield* inspect(["rev-parse", "--absolute-git-dir"]);
      if (admin.stdoutTruncated || admin.stderrTruncated)
        return { force: false, reason: "submodule inspection exceeded the limit" };
      const modules = path.join(admin.stdout.replace(/\n$/, ""), "modules");
      const stored = yield* fs.exists(modules);
      if (!stored && !(yield* fs.exists(path.join(cwd, ".gitmodules"))))
        return { force: false, reason: null, paths: [] };
      const populated = yield* inspect([
        "submodule",
        "foreach",
        "--recursive",
        "--quiet",
        'printf "%s\\0" "$toplevel/$sm_path"',
      ]);
      if (populated.stdoutTruncated || populated.stderrTruncated)
        return { force: false, reason: "submodule inspection exceeded the limit" };
      const paths = populated.stdout.split("\0").filter(Boolean);
      const pending = [modules];
      for (const submodule of paths) {
        const directory = yield* inspect(["-C", submodule, "rev-parse", "--absolute-git-dir"]);
        if (directory.stdoutTruncated || directory.stderrTruncated)
          return { force: false, reason: "submodule inspection exceeded the limit" };
        pending.push(directory.stdout.replace(/\n$/, ""));
      }
      const visited = new Set<string>();
      const repositories: string[] = [];
      while (pending.length > 0) {
        const directory = pending.pop()!;
        if (!(yield* fs.exists(directory))) continue;
        const canonical = yield* fs.realPath(directory);
        if (visited.has(canonical)) continue;
        visited.add(canonical);
        if (visited.size > 10_000)
          return { force: false, reason: "submodule inspection exceeded the limit" };
        if ((yield* fs.stat(directory)).type !== "Directory")
          return { force: false, reason: "submodule repository could not be inspected" };
        if (yield* fs.exists(path.join(directory, "HEAD"))) {
          const unpushed = yield* inspect([
            "--git-dir",
            directory,
            "--work-tree",
            cwd,
            "rev-list",
            "--max-count=1",
            "HEAD",
            // Checkpoint refs hold workspace snapshots, not commits a user could lose.
            "--exclude=refs/t3/*",
            "--all",
            "--reflog",
            "--not",
            "--remotes",
          ]);
          if (unpushed.stdoutTruncated || unpushed.stderrTruncated)
            return { force: false, reason: "submodule inspection exceeded the limit" };
          if (unpushed.stdout.trim() !== "")
            return { force: false, reason: "submodule has commits not on a remote-tracking ref" };
          repositories.push(directory);
          pending.push(path.join(directory, "modules"));
        } else {
          for (const name of yield* fs.readDirectory(directory))
            pending.push(path.join(directory, name));
        }
      }
      for (const repository of repositories) {
        const local = yield* localAdministrationReason(repository);
        if (local !== null) return { force: false, reason: local };
      }
      // Check files after walking stored history to shorten the gap before forced removal.
      for (const submodule of paths) {
        const changes = yield* localChangesReason(submodule, rules);
        if (changes !== null) return { force: false, reason: `submodule ${changes}` };
      }
      const force = stored || paths.length > 0;
      if (force && rules.worktreeKeepWhen !== "tracked-changes") {
        const root = yield* fs.realPath(cwd);
        // Git status and foreach omit files inside deinitialized gitlink directories.
        const populatedPaths = new Set(paths.map(pathKey));
        const unchecked: string[] = [];
        for (const repository of [root, ...paths]) {
          const index = yield* inspect(
            ["-C", repository, "ls-files", "--stage", "-z"],
            16 * 1024 * 1024,
          );
          if (index.stdoutTruncated || index.stderrTruncated)
            return { force: false, reason: "submodule inspection exceeded the limit" };
          for (const entry of index.stdout.split("\0")) {
            if (!entry.startsWith("160000 ")) continue;
            const submodule = path.resolve(repository, entry.slice(entry.indexOf("\t") + 1));
            if (!inside(root, submodule))
              return { force: false, reason: "submodules could not be inspected" };
            if (!populatedPaths.has(pathKey(submodule)) && (yield* fs.exists(submodule)))
              unchecked.push(submodule);
          }
        }
        let inspected = unchecked.length;
        while (unchecked.length > 0) {
          if (inspected > 10_000)
            return { force: false, reason: "submodule inspection exceeded the limit" };
          const target = unchecked.pop()!;
          if (
            (yield* fs.realPath(target)) !== path.resolve(target) ||
            (yield* fs.stat(target)).type !== "Directory"
          )
            return { force: false, reason: "submodule has local files" };
          if (path.basename(target) === "node_modules") continue;
          const names = yield* fs.readDirectory(target);
          inspected += names.length;
          for (const name of names) unchecked.push(path.join(target, name));
        }
      }
      return { force, reason: null, paths };
    },
    Effect.orElseSucceed(() => ({ force: false, reason: "submodules could not be inspected" })),
  );

  const cleanupGit = Effect.fn("StorageCleanup.cleanupGit")(function* (
    cwd: string,
    args: string[],
    command: string,
  ) {
    const result = yield* git.execute({
      operation: "StorageCleanup.cleanupGit",
      cwd,
      args,
      allowNonZeroExit: true,
      timeoutMs: CLEANUP_GIT_TIMEOUT_MS,
    });
    if (result.exitCode !== 0)
      return yield* new GitCommandError({
        operation: "StorageCleanup.cleanupGit",
        command,
        cwd,
        detail: gitErrorLines(result.stderr) || "command failed",
      });
  });

  const maybeOwnershipStore = yield* Effect.serviceOption(WorktreeOwnershipStore);
  const ownershipStore = Option.isSome(maybeOwnershipStore)
    ? maybeOwnershipStore.value
    : yield* makeWorktreeOwnershipStore();
  const withdrawn = "owner withdrew or replaced the release request";
  type PendingReleaseRecord = {
    readonly key: string;
    readonly canonicalPath: string;
    readonly stage: ReleaseStage;
    readonly state: WorkspaceState;
    readonly contents: string;
    readonly request: ReleaseRequest;
  };
  const releaseStillMatches = (release: PendingReleaseRecord) =>
    ownershipStore.getWorkspace(release.canonicalPath).pipe(
      Effect.map((row) => row?.requestJson === release.contents),
      Effect.orElseSucceed(() => false),
    );
  const withdrawRelease = Effect.fnUntraced(function* (release: PendingReleaseRecord) {
    const ok = yield* ownershipStore.withdrawRelease({
      worktreePath: release.canonicalPath,
      expectedRequestJson: release.contents,
    });
    return ok ? null : withdrawn;
  });

  const finishedSupersedingRun = (
    owner: OrchestrationV2ThreadShell,
    approved: ReleaseRequest["runId"],
  ) =>
    owner.latestRunId !== null &&
    owner.latestRunId !== approved &&
    owner.latestRunCompletedAt != null &&
    owner.activityRunStatus == null &&
    (owner.status === "completed" ||
      owner.status === "failed" ||
      owner.status === "cancelled" ||
      owner.status === "interrupted") &&
    (owner.latestUserMessageAt === null ||
      !DateTime.isGreaterThan(owner.latestUserMessageAt, owner.latestRunCompletedAt))
      ? owner.latestRunId
      : null;

  const deliveryHold = Effect.fn("StorageCleanup.deliveryHold")(function* (
    shell: OrchestrationV2ThreadShell,
    request: ReleaseRequest,
  ) {
    if (
      shell.latestRunId !== request.runId ||
      shell.status !== "completed" ||
      shell.latestRunCompletedAt == null ||
      shell.activityRunStatus != null ||
      shell.queueHeld ||
      shell.blockedOnThreadWait ||
      shell.hasActionableProposedPlan ||
      shell.goal?.status === "active" ||
      shell.pinnedAt != null ||
      (shell.pendingGuestMessageCount ?? 0) > 0 ||
      shell.pullRequests?.some((link) => link.watch !== undefined) ||
      (shell.latestUserMessageAt !== null &&
        DateTime.isGreaterThan(shell.latestUserMessageAt, shell.latestRunCompletedAt))
    )
      return "requested run has unfinished work or was superseded";
    if (request.family) {
      const changed = yield* sql`
        SELECT 1 WHERE NOT EXISTS (
          SELECT 1 FROM (SELECT run_id, status FROM orchestration_v2_projection_runs
            WHERE thread_id = ${shell.id} ORDER BY ordinal DESC LIMIT 1)
          WHERE run_id = ${request.runId} AND status = 'completed'
        )
      `.pipe(NodeSqliteClient.readOnly);
      if (changed.length) return "latest family run changed or did not complete";
    }
    if (shell.delegatedFrom) return "remote delegate ownership requires its peer";
    if (yield* engine.delegatedTaskResultPending(shell.id))
      return "run result or restart continuation is pending";
    const pending = yield* sql`
      SELECT 1 WHERE EXISTS (
        SELECT 1 FROM orchestration_v2_effect_outbox WHERE thread_id = ${shell.id}
          AND status NOT IN ('succeeded','cancelled')
      ) OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id = ${shell.id}
          AND status IN ('preparing','queued','starting','running','waiting')
      ) OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_subagents
        WHERE (thread_id = ${shell.id} OR child_thread_id = ${shell.id})
          AND (
            (origin = 'provider_native' AND NOT (status IN ('completed','failed','cancelled','interrupted') OR (status = 'idle' AND completed_at IS NOT NULL)))
            OR (origin != 'provider_native' AND (status NOT IN ('completed','failed','cancelled','interrupted') OR coalesce(completion_delivery_state,'') NOT IN ('acknowledged','delivered','disposed')))
          )
      )
    `.pipe(NodeSqliteClient.readOnly);
    if (pending.length) return "run, task delivery or durable effect is pending";
    if (
      shell.lineage.relationshipToParent === "subagent" &&
      !(yield* familyDelegateResultConsumed(sql, shell, request.runId))
    )
      return "parent has not received this delegate's result";
    if (!(yield* ownerTaskResultsConsumed(sql, shell.id)))
      return "a task result has no verified consumer in a completed run";
    return null;
  });

  const nativeSubagentDeliveryHold = Effect.fn("StorageCleanup.nativeSubagentDeliveryHold")(
    function* (
      shell: OrchestrationV2ThreadShell,
      approvedRunId: ReleaseRequest["runId"],
      parentApprovedRunId: ReleaseRequest["runId"] | null,
    ) {
      if (
        shell.latestRunId !== null ||
        shell.latestRunCompletedAt != null ||
        shell.activityRunStatus != null ||
        shell.queueHeld ||
        shell.blockedOnThreadWait ||
        shell.hasActionableProposedPlan ||
        shell.goal?.status === "active" ||
        shell.pinnedAt != null ||
        (shell.pendingGuestMessageCount ?? 0) > 0 ||
        shell.pullRequests?.some((link) => link.watch !== undefined) ||
        shell.lineage.relationshipToParent !== "subagent" ||
        shell.lineage.parentThreadId === null
      )
        return "native subagent has unfinished work or invalid lineage";
      if (shell.delegatedFrom) return "remote delegate ownership requires its peer";
      const pending = yield* sql`
        SELECT 1 WHERE EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id = ${shell.id}
        ) OR EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox WHERE thread_id = ${shell.id}
            AND status NOT IN ('succeeded','cancelled')
        ) OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_subagents
          WHERE thread_id = ${shell.id}
            AND (
              (origin = 'provider_native' AND NOT (status IN ('completed','failed','cancelled','interrupted') OR (status = 'idle' AND completed_at IS NOT NULL)))
              OR (origin != 'provider_native' AND (status NOT IN ('completed','failed','cancelled','interrupted') OR coalesce(completion_delivery_state,'') NOT IN ('acknowledged','delivered','disposed')))
            )
        )
      `.pipe(NodeSqliteClient.readOnly);
      if (pending.length) return "native subagent run, child task or durable effect is pending";
      const records = yield* sql<{
        threadId: string;
        runId: string | null;
        origin: string;
        status: string;
        completedAt: string | null;
      }>`
        SELECT thread_id AS "threadId", run_id AS "runId", origin, status, completed_at AS "completedAt"
        FROM orchestration_v2_projection_subagents
        WHERE child_thread_id = ${shell.id}
        ORDER BY updated_at DESC, subagent_id DESC
      `.pipe(NodeSqliteClient.readOnly);
      // A native subagent started inside a runless native subagent records no run: it
      // counts under the run its parent was approved with.
      const recordedRunId = (row: { runId: string | null }) => row.runId ?? parentApprovedRunId;
      if (
        records.length === 0 ||
        recordedRunId(records[0]!) !== approvedRunId ||
        records.some(
          (row) =>
            row.origin !== "provider_native" ||
            row.threadId !== shell.lineage.parentThreadId ||
            recordedRunId(row) === null ||
            !(
              ["completed", "failed", "cancelled", "interrupted"].includes(row.status) ||
              (row.status === "idle" && row.completedAt !== null)
            ),
        )
      )
        return "native subagent record changed or is still active";
      return null;
    },
  );

  const workspaceActivityHold = Effect.fn("StorageCleanup.workspaceActivityHold")(function* (
    checkout: string,
    memberIds: ReadonlySet<string>,
    activityFloor: string | null,
  ) {
    const overlapsByCwd = new Map<string, boolean>();
    const overlaps = Effect.fnUntraced(function* (cwd: string) {
      const prior = overlapsByCwd.get(cwd);
      if (prior !== undefined) return prior;
      const matches = yield* usesReleasePath(checkout, cwd);
      overlapsByCwd.set(cwd, matches);
      return matches;
    });
    let after = "";
    for (;;) {
      const commands = yield* sql<{
        id: string;
        cwd: string;
        threadId: string;
        pending: number;
      }>`
        SELECT c.task_id AS id, c.cwd, c.thread_id AS threadId,
          (c.status IN ('queued','running') OR c.delivered_at IS NULL) AS pending
        FROM command_runs c
        WHERE c.task_id > ${after} AND (
          c.status IN ('queued','running') OR c.delivered_at IS NULL OR NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_subagents t
            WHERE t.subagent_id = c.task_id AND t.thread_id = c.thread_id AND t.run_id = c.run_id
              AND t.origin = 'app_owned' AND json_type(t.payload_json, '$.command') = 'object'
              AND json_extract(t.payload_json, '$.command.cwd') = c.cwd
          )
        )
        ORDER BY c.task_id LIMIT ${RESULT_CHECK_PAGE_SIZE}
      `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
      for (const command of commands) {
        if (memberIds.has(command.threadId) || (yield* overlaps(command.cwd)))
          return command.pending
            ? "command or command delivery is pending"
            : "command result is missing its matching task record";
      }
      if (commands.length < RESULT_CHECK_PAGE_SIZE) break;
      after = commands.at(-1)!.id;
    }

    // CommandRunner prunes command_runs while task results remain in the durable projection. A task
    // that finished before this checkout existed worked in an earlier one at the same path, so only
    // tasks changed since then are read; an unreadable timestamp is read too. SQLite tests these
    // terms in written order, so the column tests come first and skip the older payloads unparsed.
    const memberIdsJson = encodeMemberIds([...memberIds]);
    after = "";
    for (;;) {
      const candidates = yield* sql<TaskResultCandidate & { cwd: string }>`
        SELECT ${taskResultCandidate(sql)}, json_extract(t.payload_json, '$.command.cwd') AS cwd
        FROM orchestration_v2_projection_subagents t
        WHERE t.subagent_id > ${after} AND t.origin = 'app_owned'
          AND (t.status NOT IN ('completed','failed','cancelled','interrupted')
            OR coalesce(julianday(t.updated_at) >= julianday(${activityFloor}), 1))
          AND t.thread_id NOT IN (SELECT value FROM json_each(${memberIdsJson}))
          AND json_type(t.payload_json, '$.command') = 'object'
          AND json_type(t.payload_json, '$.command.cwd') = 'text'
          AND ${taskRequiresResultCheck(sql)}
        ORDER BY t.subagent_id LIMIT ${RESULT_CHECK_PAGE_SIZE}
      `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
      for (const task of candidates) {
        if ((yield* overlaps(task.cwd)) && !(yield* taskWakeConsumed(sql, task)))
          return "a workspace command result has no verified consumer in a completed run";
      }
      if (candidates.length < RESULT_CHECK_PAGE_SIZE) break;
      after = candidates.at(-1)!.id;
    }
    for (const cwd of yield* providerSessions.occupiedWorkspaces) {
      if (yield* usesReleasePath(checkout, cwd))
        return "provider workspace is still open or closing";
    }
    for (const entries of liveTerminals.values()) {
      for (const terminal of entries.values()) {
        if (
          (terminal.status === "starting" || terminal.status === "running") &&
          (memberIds.has(terminal.threadId) ||
            (yield* usesReleasePath(checkout, terminal.cwd)) ||
            (terminal.worktreePath !== null &&
              (yield* usesReleasePath(checkout, terminal.worktreePath))))
        )
          return "open terminal";
      }
    }
    return null;
  });

  // Git deletes a checkout before its metadata under `<repository>/.git/worktrees`. When the
  // metadata then cannot be deleted, no checkout is left for a sweep to find and Git may no longer
  // list the worktree, so the leftover is written down here and retried until it is gone.
  const leftoversPath = path.join(config.stateDir, "storage-cleanup-leftovers.json");
  // Only a missing file is empty: an unreadable one may hold records a write would replace.
  const readLeftovers = fs.readFileString(leftoversPath).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("[]")),
    Effect.flatMap(decodeWorktreeLeftovers),
  );
  const writeLeftovers = (
    leftovers: ReadonlyArray<{
      readonly adminDir: string;
      readonly entry: StorageCleanupReportEntry;
    }>,
  ) =>
    leftovers.length === 0
      ? fs.remove(leftoversPath, { force: true })
      : writeFileStringAtomically({
          filePath: leftoversPath,
          contents: `${JSON.stringify(leftovers, null, 2)}\n`,
        });
  const worktreeAdminDir = Effect.fn("StorageCleanup.worktreeAdminDir")(function* (
    worktreePath: string,
  ) {
    const gitDir = yield* git.execute({
      operation: "StorageCleanup.worktreeAdminDir",
      cwd: worktreePath,
      args: ["rev-parse", "--absolute-git-dir"],
      timeoutMs: CLEANUP_GIT_TIMEOUT_MS,
    });
    return gitDir.stdout.trim();
  });
  const noteLeftover = Effect.fn("StorageCleanup.noteLeftover")(
    function* (adminDir: string, entry: StorageCleanupReportEntry) {
      if (entry.path === null || path.basename(path.dirname(adminDir)) !== "worktrees") return;
      // A removal Git refused keeps its checkout, and the next sweep looks at it again.
      if (yield* fs.exists(entry.path).pipe(Effect.orElseSucceed(() => true))) return;
      if (!(yield* fs.exists(adminDir).pipe(Effect.orElseSucceed(() => true)))) return;
      const others = (yield* readLeftovers).filter((leftover) => leftover.adminDir !== adminDir);
      yield* writeLeftovers([...others, { adminDir, entry }]);
    },
    Effect.catch((error) =>
      Effect.logWarning("storage cleanup could not record leftover git metadata", { error }),
    ),
  );
  const removeLeftover = Effect.fn("StorageCleanup.removeLeftover")(function* (adminDir: string) {
    // Pruning by hand frees the name, and a worktree recreated since may have taken it.
    const gitFile = yield* fs.readFileString(path.join(adminDir, "gitdir")).pipe(
      Effect.map((gitdir) => path.resolve(adminDir, gitdir.trim())),
      Effect.option,
    );
    if (Option.isSome(gitFile) && (yield* fs.exists(gitFile.value))) {
      const current = yield* worktreeAdminDir(path.dirname(gitFile.value));
      if ((yield* fs.realPath(current)) === (yield* fs.realPath(adminDir))) return false;
    }
    yield* fs.remove(adminDir, { recursive: true });
    return true;
  });
  const retryLeftovers = Effect.fn("StorageCleanup.retryLeftovers")(function* (
    entries: StorageCleanupReportEntry[],
  ) {
    const leftovers = yield* readLeftovers;
    const remaining: Array<(typeof leftovers)[number]> = [];
    for (const leftover of leftovers) {
      const { adminDir, entry } = leftover;
      if (!(yield* fs.exists(adminDir).pipe(Effect.orElseSucceed(() => true)))) continue;
      const failure = yield* removeLeftover(adminDir).pipe(
        Effect.map((removed) => {
          if (removed)
            entries.push({
              ...entry,
              outcome: "removed",
              reason: "Deleted git metadata an earlier cleanup left behind",
            });
          return null;
        }),
        Effect.catch((error) => Effect.succeed(error)),
      );
      if (failure === null) continue;
      remaining.push(leftover);
      entries.push({
        ...entry,
        outcome: "failed",
        reason: `Git metadata at ${adminDir} could not be deleted: ${cleanupFailureReason(failure)}`,
      });
      yield* Effect.logWarning("storage cleanup failed for leftover git metadata", {
        threadId: entry.threadId,
        error: failure,
      });
    }
    if (remaining.length !== leftovers.length)
      yield* writeLeftovers(remaining).pipe(
        Effect.catch((error) =>
          Effect.logWarning("storage cleanup could not update leftover git metadata", { error }),
        ),
      );
  });

  const cleanWorktrees = Effect.fn("StorageCleanup.cleanWorktrees")(function* (
    serverSettings: ServerSettings,
    now: number,
    entries: StorageCleanupReportEntry[],
    requestsOnly: boolean,
    trigger: StorageCleanupReport["trigger"],
  ) {
    const releases = new Map<string, PendingReleaseRecord>();
    const invalidRequests = new Set<string>();
    const releaseHolds = new Map<string, string>();
    const matchedReleaseKeys = new Set<string>();
    const noteReleaseHold = (canonicalPath: string, reason: string) => {
      releaseHolds.set(canonicalPath, sentence(reason));
    };
    const pendingRows = yield* ownershipStore.listPendingReleases();
    for (const row of pendingRows) {
      const key = worktreeReleaseName(row.canonicalPath);
      if (row.requestJson === null) {
        invalidRequests.add(key);
        noteReleaseHold(row.canonicalPath, "Invalid or unreadable worktree release request");
        continue;
      }
      const decoded = yield* decodeReleaseRequest(row.requestJson).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (decoded === null || decoded.worktreePath !== row.canonicalPath) {
        invalidRequests.add(key);
        noteReleaseHold(row.canonicalPath, "Invalid or unreadable worktree release request");
        continue;
      }
      releases.set(key, {
        key,
        canonicalPath: row.canonicalPath,
        stage: row.releaseStage ?? "queued",
        state: row.state,
        contents: row.requestJson,
        request: decoded,
      });
      noteReleaseHold(row.canonicalPath, "No matching checkout owner");
    }
    const hasRequests = releases.size > 0 || invalidRequests.size > 0;
    if (
      !hasRequests &&
      (requestsOnly || !anyWorktreePolicy(serverSettings, worktreeCleanupEnabled))
    )
      return { waiting: false, kept: [] };
    let waiting = false;
    const kept: string[] = [];
    const roots: Array<string> = [];
    // A git worktree's dev home is seeded from real data, so its threads and any
    // copied settings can point at the developer's real worktrees.
    const isWorktreeDevHome =
      (yield* resolveWorktreeT3Home(config.baseDir)) === path.resolve(config.baseDir);
    for (const directory of isWorktreeDevHome
      ? [config.worktreesDir]
      : managedWorktreesDirectories(
          serverSettings,
          config.worktreesDir,
          path,
          yield* HostProcess.HomeDirectory,
        )) {
      const root = yield* fs.exists(directory).pipe(
        Effect.flatMap((exists) => (exists ? realWorkspacePath(directory) : Effect.succeed(null))),
        Effect.orElseSucceed(() => null),
      );
      if (root !== null && !isFilesystemRoot(root, path)) roots.push(root);
    }
    const scratchRoot = yield* fs
      .realPath(scratchFolderRoot(config.baseDir, path))
      .pipe(Effect.orElseSucceed(() => null));
    // Nothing can bring a scratch folder's files back, so these hold whatever the retention says.
    const scratchKeepReason = Effect.fn("StorageCleanup.scratchKeepReason")(function* (
      folder: string,
      threadIds: ReadonlyArray<string>,
      rules: WorktreeCleanupRules,
    ) {
      const realParent = yield* fs.realPath(path.dirname(folder));
      if ((yield* fs.realPath(folder)) !== path.join(realParent, path.basename(folder)))
        return "folder is a symbolic link";
      // Every file here is untracked, and only "tracked-changes" lets cleanup delete those.
      if (rules.worktreeKeepWhen !== "tracked-changes") {
        const file = (yield* fs.readDirectory(folder)).find((name) => name !== "node_modules");
        if (file !== undefined) return `has local files (${file})`;
      }
      // Each run of a scheduled task works on what its earlier runs left in the folder.
      const scheduled = yield* sql<{ threadId: string }>`
        SELECT thread_id AS "threadId" FROM scheduled_tasks
        WHERE enabled = 1 AND thread_id IS NOT NULL
      `.pipe(NodeSqliteClient.readOnly);
      if (scheduled.some((task) => threadIds.includes(task.threadId)))
        return "thread has a scheduled task";
      return null;
    });
    const worktreePathReason = Effect.fn("StorageCleanup.worktreePathReason")(function* (
      worktreePath: string,
      // A released checkout is recreated from the thread's own layout on resume.
      requireManagedLayout: boolean,
    ) {
      // Allow symlinked parents, never a symlinked worktree directory.
      const realPath = yield* realWorkspacePath(worktreePath);
      const realParent = yield* realWorkspacePath(path.dirname(worktreePath));
      if (realPath !== path.join(realParent, path.basename(worktreePath)))
        return "worktree is a symbolic link";
      if (requireManagedLayout && !(yield* isManagedWorktreePath(worktreePath)))
        return "checkout is outside the managed layout for resuming this thread";
      if (!roots.some((root) => inside(root, realPath)))
        return "outside the managed worktree folder";
      const linked = yield* isLinkedWorktree(worktreePath).pipe(
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
      );
      if (!linked) return "not a linked worktree";
      return null;
    });
    // The checks a single worktree passes before removal, for one checkout of a task folder.
    const inspectCheckout = Effect.fn("StorageCleanup.inspectCheckout")(
      function* (
        checkoutPath: string,
        branch: string | null,
        rules: WorktreeCleanupRules,
        settingsChanged: Effect.Effect<boolean, ServerSettingsError>,
      ) {
        const reason =
          (yield* worktreePathReason(checkoutPath, false)) ??
          ((yield* branchChanged(checkoutPath, branch)) ? "repository or branch changed" : null) ??
          (yield* localChangesReason(checkoutPath, rules));
        if (reason !== null) return { keep: reason, force: false, bytes: null };
        const { bytes, reason: measureReason } = yield* measureWorktreeBounded(checkoutPath, true);
        if (measureReason !== null) return { keep: measureReason, force: false, bytes };
        // Measuring takes time, and what follows deletes ignored files under these rules.
        if (yield* settingsChanged)
          return { keep: "settings changed since check", force: false, bytes };
        // Before anything is deleted: a submodule may be the reason this checkout stays whole.
        const submodules = yield* submoduleRemoval(checkoutPath, rules);
        if (submodules.reason !== null)
          return { keep: submodules.reason, force: submodules.force, bytes };
        if (rules.worktreeKeepWhen === "tracked-changes" && !submodules.force)
          yield* cleanupGit(checkoutPath, ["clean", "-ffdx"], "git clean");
        return {
          keep:
            submodules.reason ??
            (submodules.force ? yield* localChangesReason(checkoutPath, rules) : null),
          force: submodules.force,
          bytes,
        };
      },
      Effect.catch((error) =>
        Effect.succeed({ keep: cleanupFailureReason(error), force: false, bytes: null }),
      ),
    );
    const deletedRows = yield* sql<{ payload_json: string; workspaceRoot: string }>`
          SELECT t.payload_json, p.workspace_root AS "workspaceRoot"
          FROM orchestration_v2_projection_threads t
          JOIN projection_projects p ON p.project_id = t.project_id
          WHERE t.deleted_at IS NOT NULL
        `.pipe(NodeSqliteClient.readOnly, NodeSqliteClient.inBackground);
    const deletedThreads = (yield* Effect.forEach(deletedRows, (row) =>
      decodeCleanupThread(row.payload_json).pipe(
        Effect.map((thread) => ({ ...thread, workspaceRoot: row.workspaceRoot })),
      ),
    )).filter((thread) => thread.worktreePath !== null && thread.branch !== null);
    const snapshot = yield* readThreads();
    const threadsById = new Map(snapshot.threads.map((thread) => [thread.id, thread]));
    // Failures are cached too, so one broken repository costs one fetch per sweep.
    const refreshedDefaultRefs = new Map<string, Map<string, Exit.Exit<void, GitCommandError>>>();
    const defaultBranches = new Map<string, string | null>();
    // Threads may store one checkout through different symlinked spellings; compare real paths.
    // Keys are only compared, never opened, so they take pathKey's Windows case folding.
    const canonicalPaths = new Map<string, string>();
    const canonical = Effect.fnUntraced(function* (target: string) {
      const resolved = path.resolve(target);
      const cached = canonicalPaths.get(resolved);
      if (cached !== undefined) return cached;
      const realPath = yield* realWorkspacePath(resolved).pipe(
        Effect.orElseSucceed(() => resolved),
      );
      const key = pathKey(realPath);
      canonicalPaths.set(resolved, key);
      return key;
    });
    // A cwd in a deleted folder cannot be resolved, so stored spellings are compared too.
    const occupies = Effect.fnUntraced(function* (
      worktreePaths: ReadonlyArray<string>,
      target: string,
    ) {
      const targets = [path.resolve(target), yield* canonical(target)];
      return worktreePaths.some((worktree) =>
        targets.some((cwd) => pathKey(cwd) === pathKey(worktree) || inside(worktree, cwd)),
      );
    });
    const hasTerminal = Effect.fnUntraced(function* (worktreePaths: ReadonlyArray<string>) {
      for (const terminal of [...liveTerminals.values()].flatMap((entries) => [
        ...entries.values(),
      ])) {
        if (terminal.status !== "starting" && terminal.status !== "running") continue;
        if (
          (terminal.worktreePath !== null &&
            (yield* occupies(worktreePaths, terminal.worktreePath))) ||
          (yield* occupies(worktreePaths, terminal.cwd))
        )
          return true;
      }
      return false;
    });
    const requestedByOwner = new Map<string, string>();
    for (const { request } of releases.values()) {
      requestedByOwner.set(request.threadId, request.worktreePath);
      for (const member of request.family ?? [])
        requestedByOwner.set(member.threadId, request.worktreePath);
    }
    const releaseAliases = new Map<string, string>();
    for (const thread of snapshot.threads) {
      const requested = requestedByOwner.get(thread.id);
      const stored = thread.worktreePath;
      if (
        requested !== undefined &&
        stored !== null &&
        stored !== requested &&
        !releaseAliases.has(stored) &&
        (yield* sameReleaseCheckout(stored, requested))
      )
        releaseAliases.set(stored, requested);
    }
    const groupPath = (stored: string) => releaseAliases.get(stored) ?? path.resolve(stored);
    const liveThreads = snapshot.threads.filter((thread) => thread.worktreePath !== null);
    const liveKeys = yield* Effect.forEach(liveThreads, (thread) =>
      canonical(groupPath(thread.worktreePath!)),
    );
    const groups = Map.groupBy(liveThreads, (_thread, index) => liveKeys[index]!);
    const deletedKeys = yield* Effect.forEach(deletedThreads, (thread) =>
      canonical(groupPath(thread.worktreePath!)),
    );
    const deletedByPath = Map.groupBy(deletedThreads, (_thread, index) => deletedKeys[index]!);
    const candidates = [
      ...[...groups].map(
        ([worktreeKey, group]) =>
          // A deleted thread still owns the worktree its remaining subagents share,
          // but only deletion cleanup acts on it; otherwise the live rules apply.
          deletedByPath
            .get(worktreeKey)
            ?.find(
              (deleted) =>
                resolveWorktreeCleanup(serverSettings, deleted.projectId).worktreeOnDelete &&
                worktreeOwner([deleted, ...group]) === deleted,
            ) ??
          worktreeOwner(group) ??
          group[0]!,
      ),
      ...deletedThreads.filter((_thread, index) => !groups.has(deletedKeys[index]!)),
    ];
    for (const thread of candidates.sort(
      (a, b) => Number(requestedByOwner.has(b.id)) - Number(requestedByOwner.has(a.id)),
    )) {
      const settings = resolveWorktreeCleanup(serverSettings, thread.projectId);
      const storedPath = path.resolve(thread.worktreePath!);
      const worktreePath = groupPath(thread.worktreePath!);
      if (!hasRequests && (requestsOnly || !worktreeCleanupEnabled(settings))) continue;
      const releaseRoot = hasRequests
        ? yield* (
            requestedByOwner.has(thread.id)
              ? releasePath(worktreePath)
              : observedCheckoutPath(worktreePath).pipe(Effect.map((real) => real ?? worktreePath))
          ).pipe(Effect.orElseSucceed(() => null))
        : worktreePath;
      const releaseKey =
        hasRequests && releaseRoot !== null ? worktreeReleaseName(releaseRoot) : "";
      const namedKey =
        hasRequests && releaseRoot !== storedPath
          ? worktreeReleaseName(storedPath)
          : hasRequests && releaseRoot !== worktreePath
            ? worktreeReleaseName(worktreePath)
            : releaseKey;
      const worktreeKey = yield* canonical(worktreePath);
      const worktreePaths = [worktreePath, worktreeKey];
      const group = groups.get(worktreeKey) ?? [];
      const invalid =
        releaseRoot === null ||
        invalidRequests.has(releaseKey) ||
        invalidRequests.has(namedKey) ||
        (invalidRequests.size > 0 &&
          group.some((member) =>
            invalidRequests.has(worktreeReleaseName(path.resolve(member.worktreePath!))),
          ));
      const release = !invalid ? (releases.get(releaseKey) ?? releases.get(namedKey)) : undefined;
      if (release?.request.threadId === thread.id) matchedReleaseKeys.add(release.key);
      if (!invalid && !release && (requestsOnly || !worktreeCleanupEnabled(settings))) continue;
      // No project threads have no branch; their folders sit directly in the scratch root.
      const scratch =
        thread.branch === null &&
        scratchRoot !== null &&
        pathKey(path.dirname(worktreeKey)) === pathKey(scratchRoot);
      const activityAt = Math.max(...group.map(storageCleanupActivityAt));
      const deleted = "workspaceRoot" in thread;
      const settlementChain = deleted
        ? []
        : worktreeSettlementChain(thread, threadsById, now, serverSettings);
      const settledThread = settlementChain.at(-1);
      const members = deleted ? [thread, ...group] : group;
      const project = deleted
        ? { workspaceRoot: thread.workspaceRoot }
        : snapshot.projects.find((entry) => entry.id === thread.projectId);
      const entry: StorageCleanupReportEntry = {
        kind: "worktree",
        outcome: "kept",
        reason: "",
        path: storedPath,
        projectPath: project?.workspaceRoot ?? null,
        threadId: thread.id,
        threadTitle: thread.title,
        bytes: null,
        files: null,
      };
      const releaseStatusPath = release?.canonicalPath;
      const keep = (reason: string) => {
        if (deleted && settings.worktreeOnDelete) kept.push(worktreePath);
        entries.push({ ...entry, reason: sentence(reason) });
        if (releaseStatusPath) noteReleaseHold(releaseStatusPath, reason);
      };
      if (invalid || releaseRoot === null) {
        keep(
          releaseRoot === null
            ? "cannot resolve checkout for release request"
            : "invalid worktree release request",
        );
        continue;
      }
      // Reasons a provider session stop or finished deletion work can clear.
      const waitForStop = (reason: string) => {
        if (deleted && settings.worktreeOnDelete) waiting = true;
        return reason;
      };
      yield* Effect.gen(function* () {
        const taskFolder = yield* taskFolders.find(worktreePath);
        // Terminals, sessions and project folders anywhere in a task folder protect all of it.
        const guardedPath = taskFolder?.root ?? worktreePath;
        const guardedPaths =
          taskFolder === null ? worktreePaths : [guardedPath, yield* canonical(guardedPath)];
        const reconciling = release?.stage === "reconciling";
        let exists = release
          ? yield* directoryEntryExists(worktreePath)
          : yield* fs.exists(guardedPath).pipe(
              // A stored path under a regular file cannot exist, but access() fails with ENOTDIR.
              Effect.catchIf(
                (error) => !release && hasNonDirectoryParent(error),
                () => Effect.succeed(false),
              ),
            );
        const isWindowsHost = yield* HostProcess.isWindows;
        if (release?.stage === "releasing" && project && (!exists || isWindowsHost)) {
          if (!(yield* releaseStillMatches(release))) return keep(withdrawn);
          const resumedClaim = yield* ownershipStore.claimRelease({
            worktreePath: release.canonicalPath,
            stage: "releasing",
            expectedRequestJson: release.contents,
          });
          if (!resumedClaim.claimed) return keep(resumedClaim.reason);
          const quarantineOnAbort = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            effect.pipe(
              Effect.onError((cause) =>
                ownershipStore
                  .quarantineRelease({
                    worktreePath: release.canonicalPath,
                    holdReason: Cause.hasFails(cause)
                      ? cleanupFailureReason(Cause.squash(cause) as { readonly message: string })
                      : "Interrupted during worktree removal",
                    expectedRequestJson: release.contents,
                  })
                  .pipe(Effect.ignore({ log: true })),
              ),
            );
          if (!exists && isWindowsHost) {
            const stages: string[] = [];
            for (const candidate of windowsRemovalStages(
              release.request.worktreePath,
              release.request.identity,
            )) {
              if (yield* fs.exists(candidate)) stages.push(candidate);
            }
            const stageResult = yield* quarantineOnAbort(
              Effect.scoped(
                Effect.gen(function* () {
                  const begins: Array<Effect.Effect<string | null>> = [];
                  for (const stage of stages) {
                    begins.push(yield* observeWorkspaceStarts(stage));
                  }
                  for (const stage of stages) {
                    const activityHold = yield* workspaceActivityHold(stage, new Set(), null);
                    if (activityHold !== null) return { done: true as const, hold: activityHold };
                  }
                  for (const begin of begins) {
                    const admissionHold = yield* begin;
                    if (admissionHold !== null) return { done: true as const, hold: admissionHold };
                  }
                  if (!(yield* releaseStillMatches(release)))
                    return { done: true as const, hold: withdrawn };
                  const finishedSetupRemoval = yield* finishWindowsSetupRemoval(
                    project.workspaceRoot,
                    release.request,
                    release.contents,
                  );
                  if (!finishedSetupRemoval) {
                    exists = yield* restoreStagedWindowsCheckout(
                      project.workspaceRoot,
                      release.request,
                    );
                  }
                  if (exists) return { done: false as const };
                  const hold = yield* finishInterruptedRemoval(
                    project.workspaceRoot,
                    release.request,
                  );
                  if (!(yield* releaseStillMatches(release)))
                    return { done: true as const, hold: withdrawn };
                  if (hold) return { done: true as const, hold };
                  const completed = yield* ownershipStore.completeRelease({
                    worktreePath: release.canonicalPath,
                    expectedRequestJson: release.contents,
                  });
                  if (!completed) return { done: true as const, hold: withdrawn };
                  return { done: true as const, hold: null };
                }),
              ),
            );
            if (stageResult.done) {
              if (stageResult.hold !== null) {
                yield* ownershipStore
                  .quarantineRelease({
                    worktreePath: release.canonicalPath,
                    holdReason: sentence(stageResult.hold),
                    expectedRequestJson: release.contents,
                  })
                  .pipe(Effect.ignore({ log: true }));
                return keep(stageResult.hold);
              }
              return;
            }
            // Checkout was restored to disk; release the claim back to quarantine so normal removal can re-verify and claim.
            yield* ownershipStore
              .quarantineRelease({
                worktreePath: release.canonicalPath,
                holdReason: "Restored staged checkout awaiting re-verification",
                expectedRequestJson: release.contents,
              })
              .pipe(Effect.ignore({ log: true }));
          } else {
            const finished = yield* quarantineOnAbort(
              Effect.gen(function* () {
                const finishedSetupRemoval =
                  !exists &&
                  (yield* finishWindowsSetupRemoval(
                    project.workspaceRoot,
                    release.request,
                    release.contents,
                  ));
                if (!finishedSetupRemoval)
                  exists = yield* restoreStagedWindowsCheckout(
                    project.workspaceRoot,
                    release.request,
                  );
                if (exists) return { done: false as const };
                const hold = yield* finishInterruptedRemoval(
                  project.workspaceRoot,
                  release.request,
                );
                if (!(yield* releaseStillMatches(release)))
                  return { done: true as const, hold: withdrawn };
                if (hold) return { done: true as const, hold };
                const completed = yield* ownershipStore.completeRelease({
                  worktreePath: release.canonicalPath,
                  expectedRequestJson: release.contents,
                });
                if (!completed) return { done: true as const, hold: withdrawn };
                return { done: true as const, hold: null };
              }),
            );
            if (finished.done) {
              if (finished.hold !== null) {
                yield* ownershipStore
                  .quarantineRelease({
                    worktreePath: release.canonicalPath,
                    holdReason: sentence(finished.hold),
                    expectedRequestJson: release.contents,
                  })
                  .pipe(Effect.ignore({ log: true }));
                return keep(finished.hold);
              }
              return;
            }
            yield* ownershipStore
              .quarantineRelease({
                worktreePath: release.canonicalPath,
                holdReason: "Interrupted removal checkout still exists on disk",
                expectedRequestJson: release.contents,
              })
              .pipe(Effect.ignore({ log: true }));
          }
        }
        if (!exists && (!release || release.stage === "releasing")) {
          if (release) {
            if (!project) return keep("project is unavailable");
            const resumedClaim = yield* ownershipStore.claimRelease({
              worktreePath: release.canonicalPath,
              stage: "releasing",
              expectedRequestJson: release.contents,
            });
            if (!resumedClaim.claimed) return keep(resumedClaim.reason);
            const hold = yield* finishInterruptedRemoval(project.workspaceRoot, release.request);
            if (!(yield* releaseStillMatches(release))) return keep(withdrawn);
            if (hold) {
              yield* ownershipStore
                .quarantineRelease({
                  worktreePath: release.canonicalPath,
                  holdReason: sentence(hold),
                  expectedRequestJson: release.contents,
                })
                .pipe(Effect.ignore({ log: true }));
              return keep(hold);
            }
            const completed = yield* ownershipStore.completeRelease({
              worktreePath: release.canonicalPath,
              expectedRequestJson: release.contents,
            });
            if (!completed) return keep(withdrawn);
          }
          return;
        }
        if (!exists && release && release.request.threadId === thread.id && deleted) {
          const result = yield* withWorkspaceLease(
            worktreePath,
            threadCommands.withLock(
              thread.id,
              Effect.gen(function* () {
                if (yield* directoryEntryExists(worktreePath))
                  return { hold: "checkout path reappeared during removal" };
                return { hold: yield* withdrawRelease(release) };
              }),
            ),
          );
          if (result.hold !== null) keep(result.hold);
          return;
        }
        if (exists && reconciling)
          return keep(
            "checkout exists; re-release from its owner to replace the unverified reconciliation claim",
          );
        if (deleted && !settings.worktreeOnDelete)
          return keep(
            release ? "worktree cleanup on thread deletion is disabled" : "no rules apply",
          );
        if (
          release &&
          (deleted ||
            (release.request.family
              ? group.length < 2 ||
                thread.lineage.parentThreadId !== null ||
                thread.lineage.rootThreadId !== thread.id
              : group.length !== 1) ||
            release.request.threadId !== thread.id ||
            release.request.branch !== thread.branch)
        ) {
          if (members.length > 1) {
            const names = members.map(({ title, id }) => `${title} (${id})`).join(", ");
            const instruction = worktreeOwner(members)
              ? "Re-release from the root thread with its family, or detach the other threads"
              : "Detach the unrelated threads, then re-release from the remaining owner";
            return keep(`checkout is shared by ${names}. ${instruction}`);
          }
          return keep(
            release.request.family
              ? "checkout does not have the requested family owner"
              : "checkout does not have the requested sole owner",
          );
        }
        // Parking a parent keeps its subagents' checkouts too, wherever the settlement chain stops.
        const subagentAncestors = Effect.fnUntraced(function* (
          members: ReadonlyArray<OrchestrationV2ThreadShell>,
        ) {
          const lineage = [...members];
          const seen = new Set(members.map((member) => member.id));
          for (const member of lineage) {
            const parentId = member.lineage.parentThreadId;
            if (member.lineage.relationshipToParent !== "subagent" || parentId === null) continue;
            if (seen.has(parentId)) continue;
            seen.add(parentId);
            const parent = yield* projections.getThreadShell(parentId);
            if (parent !== null) lineage.push(parent);
          }
          return lineage.slice(members.length);
        });
        const unlanded = deleted ? null : unlandedWorkHold(group, yield* subagentAncestors(group));
        if (unlanded !== null) return keep(unlanded);
        if (members.length > 1 && worktreeOwner(members) === undefined)
          return keep(`shared by ${members.length} threads`);
        if (project === undefined) return keep("project is unavailable");
        if (release && release.stage !== "releasing") {
          const approvals = release.request.family ?? [release.request];
          for (const approved of approvals) {
            const shell = threadsById.get(approved.threadId);
            const supersedingRun = shell && finishedSupersedingRun(shell, approved.runId);
            if (!supersedingRun) continue;
            const hold = yield* withWorkspaceLease(
              worktreePath,
              threadCommands.withLock(
                approved.threadId,
                Effect.gen(function* () {
                  const current = yield* projections.getThreadShell(approved.threadId);
                  const newer = current && finishedSupersedingRun(current, approved.runId);
                  if (!newer) return "run activity changed during inspection";
                  const hold = yield* withdrawRelease(release);
                  if (hold !== null) return hold;
                  const reason = `withdrew release request superseded by finished run ${newer}`;
                  yield* Effect.logInfo(sentence(reason), { threadId: release.request.threadId });
                  return reason;
                }),
              ),
            );
            return keep(hold);
          }
        }
        if (!group.every((member) => storageCleanupThreadIdle(member, now, serverSettings)))
          return keep(waitForStop("thread is running or has pending work"));
        if (thread.branch === null && !scratch) return keep("thread has no branch");
        if (group.some((member) => member.branch !== thread.branch))
          return keep("a subagent thread's branch differs from this worktree's branch");
        if (yield* hasTerminal(guardedPaths)) return keep(waitForStop("open terminal"));
        if (
          [...group, ...settlementChain.slice(1)].some(
            (member) =>
              member.settledAt !== null &&
              now - Math.max(DateTime.toEpochMillis(member.updatedAt), activityAt) <
                SETTLE_SCRIPT_GRACE_MS,
          )
        )
          return keep(waitForStop("settled moments ago"));
        const old =
          !deleted &&
          settings.worktreeAfterDays !== null &&
          activityAt < now - settings.worktreeAfterDays * DAY_MS;
        const settledFor =
          settledThread?.settledAt == null
            ? null
            : now - Math.max(DateTime.toEpochMillis(settledThread.settledAt), activityAt);
        const settledDays = settledFor === null ? null : Math.floor(settledFor / DAY_MS);
        const settled =
          settledFor !== null &&
          settings.worktreeSettledAfterDays !== null &&
          settledFor >= settings.worktreeSettledAfterDays * DAY_MS;
        // A worktree is unchanged before its first commit, so only finished threads qualify.
        const unchangedApplies =
          settings.worktreeUnchanged && (settledThread !== undefined || thread.archivedAt !== null);
        let eligible = release !== undefined || deleted || old || settled;
        let removalReason = release
          ? "owner released the completed run"
          : deleted
            ? "thread was deleted"
            : old
              ? `inactive for ${Math.floor((now - activityAt) / DAY_MS)} days`
              : `settled for ${settledDays} days`;
        const notDueReason =
          !deleted && settings.worktreeAfterDays !== null
            ? `inactive for ${Math.floor((now - activityAt) / DAY_MS)} of ${settings.worktreeAfterDays} days`
            : settings.worktreeSettledAfterDays !== null
              ? settledFor === null
                ? "not settled"
                : `settled for ${settledDays} of ${settings.worktreeSettledAfterDays} days`
              : settings.worktreeOnMerge
                ? "not merged"
                : unchangedApplies
                  ? "has commits beyond the default branch"
                  : settings.worktreeUnchanged
                    ? "not settled"
                    : "no rules apply";
        // The merge and unchanged rules read Git, which a scratch folder does not have.
        if (scratch && !eligible)
          return keep(
            settings.worktreeAfterDays !== null || settings.worktreeSettledAfterDays !== null
              ? notDueReason
              : "no rules apply",
          );
        // Only Git-based rules can make a not-yet-due worktree eligible, so skip Git otherwise.
        if (!eligible && !unchangedApplies && !settings.worktreeOnMerge) return keep(notDueReason);
        // Re-read this path's threads and sessions so new activity cancels removal; full per-worktree snapshots take seconds.
        const blockedSinceCheck = Effect.fnUntraced(function* () {
          const latestProjects = yield* projectStore.listShells();
          if (yield* containsProjectRoot(guardedPaths, [project, ...latestProjects]))
            return "contains a project checkout";
          const bindings = yield* projections.getThreadWorktreePaths({ includeArchived: true });
          const bindingChecks = new Map<string, boolean>();
          const boundToCheckout = Effect.fnUntraced(function* (stored: string) {
            const known = bindingChecks.get(stored);
            if (known !== undefined) return known;
            const bound = yield* sameReleaseCheckout(stored, releaseRoot);
            bindingChecks.set(stored, bound);
            return bound;
          });
          const latest = [];
          if (release) {
            for (const other of bindings) {
              const approved =
                other.threadId === thread.id ||
                release.request.family?.some((member) => member.threadId === other.threadId);
              if (approved) {
                if (!(yield* boundToCheckout(other.worktreePath)))
                  return "approved checkout binding changed";
                latest.push(other);
                continue;
              }
              const otherCanonical = yield* observedCheckoutPath(path.resolve(other.worktreePath));
              if (otherCanonical === null) continue;
              if (
                pathKey(otherCanonical) === pathKey(releaseRoot) ||
                inside(releaseRoot, otherCanonical) ||
                inside(otherCanonical, releaseRoot)
              )
                return "checkout is shared by another thread";
            }
          } else {
            const bindingKeys = yield* Effect.forEach(bindings, (binding) =>
              canonical(binding.worktreePath),
            );
            for (const [index, binding] of bindings.entries()) {
              if (bindingKeys[index] === worktreeKey) latest.push(binding);
            }
          }
          if (yield* hasTerminal(guardedPaths)) return waitForStop("open terminal");
          if (deleted) {
            if (
              !resolveWorktreeCleanup(yield* settingsService.getSettings, thread.projectId)
                .worktreeOnDelete
            )
              return "thread or cleanup settings changed since check";
            // Durable deletion cleanup must succeed or be explicitly cancelled before removing its checkout.
            const pendingCleanup = yield* sql<{ status: string }>`
              SELECT status FROM orchestration_v2_effect_outbox
              WHERE thread_id = ${thread.id} AND status NOT IN ('succeeded', 'cancelled')
            `.pipe(NodeSqliteClient.readOnly);
            // Failed effects never retry, so only running work can finish and free the path.
            if (pendingCleanup.some((row) => row.status !== "failed"))
              return waitForStop("thread deletion is still pending");
            if (pendingCleanup.length > 0) return "thread deletion is still pending";
          }
          const latestShells = yield* Effect.forEach(latest, (entry) =>
            projections.getThreadShell(entry.threadId),
          );
          const latestGroup = latestShells.filter((shell) => shell !== null);
          // A park and un-settle between the two reads can leave every compared date unchanged, and a
          // parent can park whether or not it was part of the first settlement chain.
          const latestUnlanded = deleted
            ? null
            : unlandedWorkHold(latestGroup, yield* subagentAncestors(latestGroup));
          if (latestUnlanded !== null) return latestUnlanded;
          if (release) {
            for (const shell of latestGroup)
              if (shell.worktreePath === null || !(yield* boundToCheckout(shell.worktreePath)))
                return "approved checkout binding changed";
          }
          const latestKeys = release
            ? []
            : yield* Effect.forEach(latestGroup, (shell) =>
                shell.worktreePath === null ? Effect.succeed(null) : canonical(shell.worktreePath),
              );
          const latestOwner = worktreeOwner(deleted ? [thread, ...latestGroup] : latestGroup);
          if (
            latestGroup.length !== group.length ||
            latestOwner?.id !== thread.id ||
            latestOwner?.branch !== thread.branch ||
            latestGroup.some((shell, index) => {
              const previous = group.find((member) => member.id === shell.id);
              return (
                previous === undefined ||
                shell.branch !== thread.branch ||
                !Equal.equals(shell.settledAt, previous.settledAt) ||
                (shell.settledAt !== null && !Equal.equals(shell.updatedAt, previous.updatedAt)) ||
                !storageCleanupThreadIdle(shell, now, serverSettings) ||
                (!release && latestKeys[index] !== worktreeKey) ||
                storageCleanupActivityAt(shell) !== storageCleanupActivityAt(previous)
              );
            })
          )
            return waitForStop("thread activity or shared worktree changed since check");
          if (release) {
            // A closed, unused side chat keeps its worktree binding. Recheck its provenance and
            // deletion effects on the same lease as the live owners, including the final recheck.
            const leafSuffix = path.sep + path.basename(worktreePath);
            const tombstones = yield* sql<{ deletedWorktree: string; unused: string | null }>`
              SELECT json_extract(t.payload_json, '$.worktreePath') AS "deletedWorktree",
                CASE WHEN NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id)
                  AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_messages m WHERE m.thread_id = t.thread_id)
                  AND NOT EXISTS (SELECT 1 FROM command_runs c WHERE c.thread_id = t.thread_id)
                  AND NOT EXISTS (SELECT 1 FROM orchestration_v2_effect_outbox e
                    WHERE e.thread_id = t.thread_id AND e.status != 'succeeded')
                  AND EXISTS (SELECT 1 FROM orchestration_v2_effect_outbox e WHERE e.thread_id = t.thread_id
                    AND e.status = 'succeeded' AND e.effect_type IN ('scheduled-tasks.cleanup','terminal.cleanup','preview.cleanup')
                    GROUP BY e.command_id HAVING count(DISTINCT e.effect_type) = 3)
                  THEN t.payload_json END AS unused
              FROM orchestration_v2_projection_threads t WHERE t.deleted_at IS NOT NULL
                AND substr(json_extract(t.payload_json, '$.worktreePath'), -length(${leafSuffix})) = ${leafSuffix} COLLATE NOCASE
            `.pipe(NodeSqliteClient.readOnly);
            const closedSideChats = [];
            for (const row of tombstones) {
              if (!(yield* boundToCheckout(row.deletedWorktree))) {
                if (yield* usesReleasePath(releaseRoot, row.deletedWorktree))
                  return "a deleted thread has an overlapping checkout";
                continue;
              }
              const side = row.unused === null ? null : yield* decodeCleanupThread(row.unused);
              if (
                !side ||
                side.deletedAt === null ||
                side.projectId !== thread.projectId ||
                side.branch !== thread.branch ||
                side.lineage.sideChat !== true ||
                side.lineage.relationshipToParent !== "fork" ||
                side.lineage.rootThreadId !== thread.id
              )
                return "checkout still has a deleted owner";
              closedSideChats.push(side);
            }
            if (
              closedSideChats.length &&
              worktreeOwner([...latestGroup, ...closedSideChats])?.id !== thread.id
            )
              return "deleted side chat does not belong to the checkout family";
            const { family } = release.request;
            if (family && family.length !== latestGroup.length)
              return "approved worktree family changed";
            for (const current of latestGroup) {
              const approved = family?.find((member) => member.threadId === current.id);
              const isNativeSubagent =
                approved !== undefined &&
                current.id !== thread.id &&
                current.latestRunId === null &&
                current.lineage.relationshipToParent === "subagent";
              if (
                family &&
                (!approved ||
                  approved.projectId !== thread.projectId ||
                  current.projectId !== thread.projectId ||
                  !familyMemberSettled(current, thread, isNativeSubagent) ||
                  !Equal.equals(current.lineage, approved.lineage) ||
                  (current.id === thread.id && approved.runId !== release.request.runId))
              )
                return "approved worktree family changed or is unsettled";
              const parent = latestGroup.find(
                (member) => member.id === current.lineage.parentThreadId,
              );
              const hold = isNativeSubagent
                ? yield* nativeSubagentDeliveryHold(
                    current,
                    approved.runId,
                    parent?.latestRunId === null
                      ? (family?.find((member) => member.threadId === parent.id)?.runId ?? null)
                      : null,
                  )
                : yield* deliveryHold(current, {
                    ...release.request,
                    runId: approved?.runId ?? release.request.runId,
                  });
              if (hold !== null) return hold;
            }
            const activity = yield* workspaceActivityHold(
              release.request.worktreePath,
              new Set(latestGroup.map((member) => member.id)),
              checkoutActivityFloor(release.request.identity),
            );
            if (activity !== null) return activity;
            if (!(yield* releaseStillMatches(release))) return withdrawn;
          }
          if (settlementChain.length > 1) {
            const ancestors = yield* Effect.forEach(settlementChain.slice(1), (ancestor) =>
              projections.getThreadShell(ancestor.id),
            );
            const latestSettlement = worktreeSettlementChain(
              latestGroup.find((shell) => shell.id === thread.id)!,
              new Map(
                [...latestGroup, ...ancestors.filter((ancestor) => ancestor !== null)].map(
                  (ancestor) => [ancestor.id, ancestor],
                ),
              ),
              now,
              serverSettings,
            ).at(-1);
            if (
              latestSettlement?.id !== settledThread?.id ||
              !Equal.equals(latestSettlement?.settledAt, settledThread?.settledAt) ||
              !Equal.equals(latestSettlement?.updatedAt, settledThread?.updatedAt)
            )
              return "parent settlement changed since check";
          }
          // Sessions can outlive their run and can be shared across app threads.
          const sessionRows = yield* sql<{ payload_json: string }>`
            SELECT payload_json FROM orchestration_v2_projection_provider_sessions
            WHERE status != 'stopped'
          `.pipe(NodeSqliteClient.readOnly);
          const sessions = yield* Effect.forEach(sessionRows, (row) =>
            decodeCleanupSession(row.payload_json),
          );
          // Ready persisted sessions may have released their runtime; only live sessions protect the path.
          for (const session of sessions) {
            if (
              (release
                ? yield* usesReleasePath(worktreePath, session.cwd)
                : yield* occupies(guardedPaths, session.cwd)) &&
              (yield* providerSessions.isLive(session.id))
            )
              return waitForStop("provider session is still open");
          }
          return null;
        });
        const withReleaseOwnerLocks = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
          // Parent-before-child matches the dispatch lock order.
          const ordered = [thread.id];
          if (release?.request.family) {
            const byParent = Map.groupBy(group, (member) => member.lineage.parentThreadId);
            for (const id of ordered)
              for (const child of byParent.get(id) ?? []) ordered.push(child.id);
          }
          return ordered.reduceRight((locked, id) => threadCommands.withLock(id, locked), effect);
        };
        if (release && !exists) {
          const beginReconciliation = yield* observeWorkspaceStarts(worktreePath, {
            allowMissing: true,
          });
          const hold = yield* withWorkspaceLease(
            worktreePath,
            withReleaseOwnerLocks(
              Effect.gen(function* () {
                const blocked = yield* blockedSinceCheck();
                if (blocked !== null) return blocked;
                const missingHold = yield* finishInterruptedRemoval(
                  project.workspaceRoot,
                  release.request,
                  false,
                );
                if (missingHold !== null) return missingHold;
                const admissionHold = yield* beginReconciliation;
                if (admissionHold !== null) return admissionHold;
                const syncHold = yield* ownershipStore
                  .syncWorkspaceOwnersFromProjection(release.canonicalPath)
                  .pipe(
                    Effect.as(null),
                    Effect.catch((error) => Effect.succeed(cleanupFailureReason(error))),
                  );
                if (syncHold !== null) return syncHold;
                const claimed = yield* ownershipStore.claimRelease({
                  worktreePath: release.canonicalPath,
                  stage: "reconciling",
                  expectedRequestJson: release.contents,
                  allowedOwnerThreadIds: group.map((member) => member.id),
                });
                if (!claimed.claimed) return claimed.reason;
                if (yield* directoryEntryExists(worktreePath)) {
                  yield* ownershipStore
                    .setReleaseStage({
                      worktreePath: release.canonicalPath,
                      state: "active",
                      releaseStage: "queued",
                      holdReason: "Checkout path reappeared during removal",
                      expectedRequestJson: release.contents,
                    })
                    .pipe(Effect.ignore({ log: true }));
                  return "checkout path reappeared during removal";
                }
                const completed = yield* ownershipStore.completeRelease({
                  worktreePath: release.canonicalPath,
                  expectedRequestJson: release.contents,
                });
                if (!completed) return withdrawn;
                return null;
              }),
            ),
          );
          if (hold !== null) keep(hold);
          return;
        }
        const settingsChangedSinceCheck = Effect.gen(function* () {
          const currentSettings = yield* settingsService.getSettings;
          const current = resolveWorktreeCleanup(currentSettings, thread.projectId);
          return (
            currentSettings.autoResumeLimitedThreads !== serverSettings.autoResumeLimitedThreads ||
            currentSettings.snoozeLimitedThreads !== serverSettings.snoozeLimitedThreads ||
            Object.keys(settings).some(
              (key) =>
                current[key as keyof typeof settings] !== settings[key as keyof typeof settings],
            )
          );
        });
        // Registered before the checks below, so a use or a park of the checkout during them holds
        // removal back, and one that comes after the commit waits for the removal. A task folder
        // is removed with every checkout beside its project folder, so all of it is observed.
        const beginRemoval = yield* observeWorkspaceStarts(
          release ? releaseRoot : (taskFolder?.root ?? worktreePath),
        );
        if (scratch) {
          const threadIds = group.map((member) => member.id);
          const blocked =
            (yield* scratchKeepReason(worktreePath, threadIds, settings)) ??
            (yield* blockedSinceCheck());
          if (blocked !== null) return keep(blocked);
          const inspection = yield* measureWorktreeBounded(worktreePath, "plain-folder");
          if (inspection.reason !== null) return keep(inspection.reason);
          return yield* withWorkspaceLease(
            worktreePath,
            Effect.gen(function* () {
              // Walked again under the lease: a repository deleted with the folder is gone for good.
              const finalInspection = yield* measureWorktreeBounded(worktreePath, "plain-folder");
              if (finalInspection.reason !== null) return keep(finalInspection.reason);
              // The walk takes time, so the cheap checks run last, right before removal.
              const blockedWhileMeasuring =
                (yield* scratchKeepReason(worktreePath, threadIds, settings)) ??
                (yield* blockedSinceCheck());
              if (blockedWhileMeasuring !== null) return keep(blockedWhileMeasuring);
              if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
              const admissionHold = yield* beginRemoval;
              if (admissionHold !== null) return keep(admissionHold);
              yield* fs.remove(worktreePath, { recursive: true });
              entries.push({
                ...entry,
                outcome: "removed",
                reason: sentence(removalReason),
                bytes: inspection.bytes,
              });
              // The stored path stays so the next turn recreates the folder, empty.
              yield* Effect.logInfo("storage cleanup removed scratch folder", {
                threadId: thread.id,
              });
            }),
          );
        }
        if (taskFolder !== null && !release) {
          // Merged and unchanged compare one branch with one default branch; a task folder has
          // a repository per folder, so only age, settling and deletion remove it.
          if (!eligible) return keep(notDueReason);
          const blockedTaskFolder = yield* blockedSinceCheck();
          if (blockedTaskFolder !== null) return keep(blockedTaskFolder);
          return yield* withWorkspaceLease(
            worktreePath,
            Effect.gen(function* () {
              const blockedSinceLease = yield* blockedSinceCheck();
              if (blockedSinceLease !== null) return keep(blockedSinceLease);
              if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
              const admissionHold = yield* beginRemoval;
              if (admissionHold !== null) return keep(admissionHold);
              const checkoutBytes = new Map<string, number | null>();
              const adminDirs = new Map<string, string>();
              // Each checkout passes the checks a single worktree does, or it stays.
              const result = yield* taskFolders.remove({
                root: taskFolder.root,
                force: false,
                forget: deleted,
                projectCommands: TaskFolders.projectCommandsForLink(thread.linkOrigin),
                inspect: (checkout) =>
                  worktreeAdminDir(checkout.worktreePath).pipe(
                    Effect.map((adminDir) => adminDirs.set(checkout.worktreePath, adminDir)),
                    Effect.ignore,
                    Effect.andThen(
                      inspectCheckout(
                        checkout.worktreePath,
                        thread.branch,
                        settings,
                        settingsChangedSinceCheck,
                      ),
                    ),
                    Effect.tap(({ bytes }) =>
                      Effect.sync(() => checkoutBytes.set(checkout.worktreePath, bytes)),
                    ),
                    Effect.provideService(FileSystem.FileSystem, fs),
                    Effect.provideService(Path.Path, path),
                  ),
              });
              for (const removedPath of result.removed)
                entries.push({
                  ...entry,
                  path: removedPath,
                  outcome: "removed",
                  reason: sentence(removalReason),
                  bytes: checkoutBytes.get(removedPath) ?? null,
                });
              for (const keptCheckout of result.kept) {
                entries.push({
                  ...entry,
                  path: keptCheckout.path,
                  reason: sentence(keptCheckout.reason),
                });
                const adminDir = adminDirs.get(keptCheckout.path);
                if (adminDir !== undefined)
                  yield* noteLeftover(adminDir, { ...entry, path: keptCheckout.path });
              }
              if (result.kept.length > 0 && deleted && settings.worktreeOnDelete)
                kept.push(worktreePath);
              yield* gitManager.invalidateStatus(project.workspaceRoot);
              yield* Effect.logInfo("storage cleanup removed task folder", {
                threadId: thread.id,
                removed: result.removed.length,
                kept: result.kept.length,
              });
            }),
          );
        }
        const pathReason = yield* worktreePathReason(worktreePath, release !== undefined);
        if (pathReason !== null) return keep(pathReason);
        if (yield* containsProjectRoot(worktreePaths, [project, ...snapshot.projects]))
          return keep("contains a project checkout");
        if (yield* branchChanged(worktreePath, thread.branch)) {
          // A deleted owner cannot follow, so its remaining subagents stay on its branch.
          if (!deleted) yield* followBranch(worktreePath);
          return keep("repository or branch changed");
        }
        const realPath = yield* realWorkspacePath(worktreePath);
        const head = yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" });
        if (
          release &&
          (head.commitSha !== release.request.head || realPath !== release.request.worktreePath)
        )
          return keep("requested checkout or commit changed");
        if (!eligible) {
          const repositoryCwd = path.resolve(project.workspaceRoot);
          const remotes = yield* git.execute({
            operation: "StorageCleanup.listRemotes",
            cwd: repositoryCwd,
            args: ["remote"],
          });
          const remote =
            remotes.stdout.trim() === ""
              ? null
              : yield* git.resolvePrimaryRemoteName(repositoryCwd);
          let branch: string | null | undefined;
          let defaultRef: string;
          if (remote === null) {
            if (!unchangedApplies)
              return keep(
                settings.worktreeUnchanged
                  ? notDueReason
                  : "no remote is configured for merged-worktree cleanup",
              );
            const projectHead = yield* git.execute({
              operation: "StorageCleanup.resolveProjectBranch",
              cwd: repositoryCwd,
              args: ["symbolic-ref", "--quiet", "HEAD"],
              allowNonZeroExit: true,
            });
            if (projectHead.exitCode !== 0) return keep("project branch is unavailable");
            defaultRef = gitOutputLine(projectHead.stdout);
            branch = defaultRef.slice("refs/heads/".length);
          } else {
            const defaultBranchKey = `${repositoryCwd}\0${remote}`;
            branch = defaultBranches.get(defaultBranchKey);
            if (branch === undefined) {
              branch = yield* git.resolveDefaultBranchName(repositoryCwd, remote);
              // Without a local HEAD ref, only the remote can identify its default;
              // a conventional name may be a feature branch.
              if (branch === null) {
                branch = yield* git
                  .executeRemote({
                    operation: "StorageCleanup.resolveDefaultBranch",
                    cwd: repositoryCwd,
                    args: ["ls-remote", "--symref", "--", remote, "HEAD"],
                    timeoutMs: 20_000,
                    fallbackErrorDetail: "Git could not read the remote's default branch.",
                  })
                  .pipe(
                    Effect.map(
                      (result) =>
                        /^ref: refs\/heads\/(.+)\tHEAD\r?$/m.exec(result.stdout)?.[1] ?? null,
                    ),
                    Effect.orElseSucceed(() => null),
                  );
              }
              defaultBranches.set(defaultBranchKey, branch);
            }
            if (branch === null) return keep("default branch is unavailable");
            defaultRef = `refs/remotes/${remote}/${branch}`;
            const refreshed =
              refreshedDefaultRefs.get(repositoryCwd) ??
              new Map<string, Exit.Exit<void, GitCommandError>>();
            let refresh = refreshed.get(defaultRef);
            if (refresh === undefined) {
              refresh = yield* Effect.exit(
                git.fetchRemoteTrackingBranch({
                  cwd: repositoryCwd,
                  remoteName: remote,
                  remoteBranch: branch,
                }),
              );
              refreshed.set(defaultRef, refresh);
              refreshedDefaultRefs.set(repositoryCwd, refreshed);
            }
            yield* refresh;
          }
          const base = yield* git.resolveCommit({
            cwd: worktreePath,
            revision: defaultRef,
          });
          const ancestor = yield* git.execute({
            operation: "StorageCleanup.integratedBranch",
            cwd: worktreePath,
            args: ["merge-base", "--is-ancestor", head.commitSha, base.commitSha],
            allowNonZeroExit: true,
          });
          // Work that reached the default branch under other SHAs (cherry-pick, a rebase shipped
          // from another worktree) counts as integrated too.
          const integrated =
            ancestor.exitCode === 0 ||
            (yield* git.countUnmergedCommits({ cwd: worktreePath, baseRef: base.commitSha })) === 0;
          eligible = integrated && unchangedApplies;
          if (eligible)
            removalReason =
              remote === null
                ? "no commits beyond the project branch"
                : "its changes are on the default branch";
          // A subagent's isolated branch ships through its parent's pull request or a direct
          // merge, never a pull request of its own, so a finished one counts once on the default.
          const subagentFinished =
            settings.worktreeOnMerge &&
            thread.lineage.relationshipToParent === "subagent" &&
            settledThread !== undefined;
          if (!eligible && integrated && remote !== null && subagentFinished) {
            eligible = true;
            removalReason = "work is on the default branch";
          }
          if (!eligible && remote !== null && settings.worktreeOnMerge && thread.branch !== null) {
            const pullRequest = yield* gitManager.branchPullRequest(
              { cwd: worktreePath, branch: thread.branch },
              { refresh: true, includeHeadRepository: true },
            );
            eligible = storageCleanupPullRequestMerged(pullRequest, {
              branch: thread.branch,
              defaultBranch: branch,
              headSha: head.commitSha,
              integrated,
            });
            if (eligible) removalReason = "pull request was merged";
          }
          // Squash and rebase merges leave a subagent's commits off the default branch, so
          // its work counts as shipped when a parent's merged pull request head contains it.
          if (!eligible && subagentFinished && remote !== null) {
            const seen = new Set<string>([thread.id]);
            let child: Pick<OrchestrationV2ThreadShell, "lineage"> = thread;
            while (!eligible && child.lineage.relationshipToParent === "subagent") {
              const parent = threadsById.get(child.lineage.parentThreadId!);
              if (parent === undefined || seen.has(parent.id)) break;
              seen.add(parent.id);
              child = parent;
              if (parent.branch === null || parent.branch === thread.branch) continue;
              const pullRequest = yield* gitManager.branchPullRequest(
                { cwd: worktreePath, branch: parent.branch },
                { refresh: true, includeHeadRepository: true },
              );
              const headSha = pullRequest?.headSha;
              if (
                pullRequest?.state !== "merged" ||
                pullRequest.baseRef !== branch ||
                typeof headSha !== "string" ||
                !/^[0-9a-f]{40,64}$/i.test(headSha)
              )
                continue;
              const shipped = yield* git.execute({
                operation: "StorageCleanup.shippedThroughParent",
                cwd: worktreePath,
                args: ["merge-base", "--is-ancestor", head.commitSha, headSha],
                allowNonZeroExit: true,
              });
              eligible = shipped.exitCode === 0;
              if (eligible) removalReason = "parent's pull request was merged";
            }
          }
          if (!eligible && remote === null)
            return keep(integrated ? notDueReason : "has commits beyond the project branch");
        }
        if (!eligible) return keep(notDueReason);
        // A full status walks the whole checkout, so only a removable worktree pays for it.
        const changes = release ? null : yield* localChangesReason(worktreePath, settings);
        if (changes !== null) return keep(changes);
        const blocked = yield* blockedSinceCheck();
        if (blocked !== null) return keep(blocked);
        if (release && !isWindowsHost) {
          const hold = yield* releaseHold(release.request, project.workspaceRoot);
          if (hold !== null) return keep(hold);
        }
        // Inspect before the lease; provider startup must not wait for directory traversal.
        // A released checkout is not reported by size, so its walk only looks for nested repositories.
        const inspection = yield* measureWorktree(worktreePath, true, release === undefined);
        if (inspection.reason !== null) return keep(inspection.reason);
        const bytes = inspection.bytes;
        yield* withWorkspaceLease(
          worktreePath,
          Effect.gen(function* () {
            const pathReason = yield* worktreePathReason(worktreePath, release !== undefined);
            if (pathReason !== null) return keep(pathReason);
            const blockedWhileMeasuring = yield* blockedSinceCheck();
            if (blockedWhileMeasuring !== null) return keep(blockedWhileMeasuring);
            if (yield* branchChanged(worktreePath, thread.branch))
              return keep("repository or branch changed since check");
            if (
              (yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" })).commitSha !==
              head.commitSha
            )
              return keep("commit changed since check");
            if (!release) {
              const changes = yield* localChangesReason(worktreePath, settings);
              if (changes !== null) return keep(changes);
            }
            if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
            const submodules = release
              ? { force: false, reason: null, paths: [] }
              : yield* submoduleRemoval(worktreePath, settings);
            if (submodules.reason !== null) return keep(submodules.reason);
            if (submodules.force) {
              const changes = yield* localChangesReason(worktreePath, settings);
              if (changes !== null) return keep(changes);
            }
            if (!release) {
              // Git status ignores metadata. Inspect every populated checkout after the history
              // walk and final status checks, before either clean or forced removal can delete data.
              for (const cwd of [...submodules.paths, worktreePath]) {
                const hold = yield* trackedPosixMetadataHold(cwd, undefined, {
                  allowFlagged: true,
                });
                if (hold !== null) return keep(cwd === worktreePath ? hold : `submodule ${hold}`);
              }
              const admissionHold = yield* beginRemoval;
              if (admissionHold !== null) return keep(admissionHold);
              if (!submodules.force && settings.worktreeKeepWhen === "tracked-changes") {
                yield* cleanupGit(worktreePath, ["clean", "-ffdx"], "git clean");
                const hold = yield* trackedPosixMetadataHold(worktreePath, undefined, {
                  allowFlagged: true,
                });
                if (hold !== null) return keep(hold);
              }
            }
            const repository = yield* worktreeRepository(worktreePath);
            const adminDir = yield* worktreeAdminDir(worktreePath);
            const prepareRemoval = prepareLinkedWorktreeRemoval({
              operation: "StorageCleanup.cleanupGit",
              ...(release
                ? {
                    release: {
                      ...release.request,
                      ...(!release.request.savedFiles || release.request.savedSetupExtras
                        ? { setupReceiptHash: releaseDigest(release.contents) }
                        : {}),
                    },
                  }
                : {}),
              cwd: repository,
              worktreePath: release?.request.worktreePath ?? worktreePath,
              // Git requires force for submodules; recursive checks above cannot make removal atomic.
              force: submodules.force,
              execute: git.execute,
              awaitIndexRefresh: git.awaitWorktreeIndexRefresh,
              run: (args) => cleanupGit(repository, [...args], "git worktree remove"),
            });
            if (release) {
              const removeApproved = Effect.gen(function* () {
                const prepared = yield* Effect.result(prepareRemoval);
                const lastHold = yield* blockedSinceCheck();
                if (lastHold !== null) return lastHold;
                // The Windows preflight can walk the index and wait for Git status. Verify the
                // receipt's checkout and local data after that wait, while the family locks are held.
                const changed = yield* releaseHold(release.request, project.workspaceRoot);
                if (changed !== null) return changed;
                // Report a receipt hold before a lower-level removal refusal (for example, dirty files).
                if (Result.isFailure(prepared)) return yield* prepared.failure;
                const admissionHold = yield* beginRemoval;
                if (admissionHold !== null) return admissionHold;
                const syncHold = yield* ownershipStore
                  .syncWorkspaceOwnersFromProjection(release.canonicalPath)
                  .pipe(
                    Effect.as(null),
                    Effect.catch((error) => Effect.succeed(cleanupFailureReason(error))),
                  );
                if (syncHold !== null) return syncHold;
                const claimed = yield* ownershipStore.claimRelease({
                  worktreePath: release.canonicalPath,
                  stage: "releasing",
                  expectedRequestJson: release.contents,
                  allowedOwnerThreadIds: group.map((member) => member.id),
                });
                if (!claimed.claimed) return claimed.reason;
                yield* prepared.success.pipe(
                  Effect.onError((cause) =>
                    ownershipStore
                      .quarantineRelease({
                        worktreePath: release.canonicalPath,
                        holdReason: Cause.hasFails(cause)
                          ? cleanupFailureReason(
                              Cause.squash(cause) as { readonly message: string },
                            )
                          : "Interrupted during worktree removal",
                        expectedRequestJson: release.contents,
                      })
                      .pipe(Effect.ignore({ log: true })),
                  ),
                );
                const completed = yield* ownershipStore.completeRelease({
                  worktreePath: release.canonicalPath,
                  expectedRequestJson: release.contents,
                });
                if (!completed) return withdrawn;
                return null;
              });
              const removed = yield* withReleaseOwnerLocks(removeApproved);
              if (removed !== null) return keep(removed);
            } else
              yield* Effect.flatten(prepareRemoval).pipe(
                Effect.tapError(() => noteLeftover(adminDir, entry)),
              );
            entries.push({ ...entry, outcome: "removed", reason: sentence(removalReason), bytes });
            yield* gitManager.invalidateStatus(project.workspaceRoot);
            // Preserve branch/path so ProviderTurnStartService can recreate the checkout on resume.
            yield* Effect.logInfo("storage cleanup removed worktree", { threadId: thread.id });
          }),
        );
      }).pipe(
        Effect.scoped,
        Effect.catchIf(
          (error) => !release && isWorkspaceLeasePathError(error) && hasNonDirectoryParent(error),
          () => Effect.void,
        ),
        Effect.catch((error) =>
          Effect.gen(function* () {
            entries.push({
              ...entry,
              outcome: "failed",
              reason: cleanupFailureReason(error),
            });
            if (releaseStatusPath) noteReleaseHold(releaseStatusPath, cleanupFailureReason(error));
            if (deleted && settings.worktreeOnDelete) kept.push(worktreePath);
            yield* Effect.logWarning("storage cleanup failed for worktree", {
              threadId: thread.id,
              error,
            });
          }),
        ),
      );
    }
    for (const release of releases.values()) {
      if (matchedReleaseKeys.has(release.key)) continue;
      const request = release.request;
      const target = request.worktreePath;
      if (!path.isAbsolute(target) || isNetworkPath(target)) {
        noteReleaseHold(release.canonicalPath, "cannot verify an unmanaged checkout path");
        continue;
      }
      const owner = threadsById.get(request.threadId);
      const projectId =
        owner?.projectId ??
        request.family?.find((member) => member.threadId === request.threadId)?.projectId;
      const projectRoot =
        deletedThreads.find((thread) => thread.id === request.threadId)?.workspaceRoot ??
        snapshot.projects.find((project) => project.id === projectId)?.workspaceRoot;
      const hold = yield* withWorkspaceLease(
        target,
        threadCommands.withLock(
          request.threadId,
          Effect.gen(function* () {
            if (yield* directoryEntryExists(target))
              return releaseHolds.get(release.canonicalPath) === "No matching checkout owner"
                ? "checkout still exists without a matching owner"
                : undefined;
            if (projectRoot === undefined)
              return "cannot verify Git registration because the project is unavailable";
            const registration = yield* missingReleaseRegistrationHold(projectRoot, request);
            if (registration !== null) return registration;
            if (yield* HostProcess.isWindows)
              for (const stage of windowsRemovalStages(target, request.identity))
                if (yield* directoryEntryExists(stage)) return "staged checkout requires its owner";
            if (yield* directoryEntryExists(target))
              return "checkout path reappeared during removal";
            return yield* withdrawRelease(release);
          }),
        ),
      ).pipe(Effect.catch((error) => Effect.succeed(cleanupFailureReason(error))));
      if (hold === undefined) continue;
      if (hold !== null) noteReleaseHold(release.canonicalPath, hold);
      else
        entries.push({
          kind: "worktree",
          outcome: "kept",
          reason:
            "Withdrew release request because the checkout path is gone and no thread owns it",
          path: target,
          projectPath: projectRoot ?? null,
          threadId: request.threadId,
          threadTitle: owner?.title ?? null,
          bytes: null,
          files: null,
        });
    }
    for (const [canonicalPath, holdReason] of releaseHolds) {
      yield* ownershipStore.setHoldReason({ worktreePath: canonicalPath, holdReason }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not save worktree release hold reason", {
            worktreePath: canonicalPath,
            error,
          }),
        ),
      );
    }
    if (!requestsOnly)
      yield* reportOrphanWorktrees(
        roots,
        yield* projectStore.list({ includeDeleted: true }),
        entries,
        scratchRoot,
        trigger,
      );
    return { waiting, kept };
  });

  const cleanFiles = Effect.fn("StorageCleanup.cleanFiles")(function* (
    root: string,
    days: number | null,
    now: number,
    rotatedLogs: boolean,
    removed: { files: number; bytes: number },
  ) {
    if (days === null || !(yield* fs.exists(root))) return removed;
    // A symlinked parent (a linked T3 home) is fine; a symlinked folder is not.
    const realRoot = yield* fs.realPath(root);
    const realParent = yield* fs.realPath(path.dirname(root));
    if (realRoot !== path.join(realParent, path.basename(root))) return removed;
    const visit = Effect.fn("StorageCleanup.visitFiles")(function* (
      directory: string,
    ): Effect.fn.Return<void, PlatformError | ServerSettingsError> {
      for (const name of yield* fs.readDirectory(directory)) {
        const target = path.join(directory, name);
        if (!inside(realRoot, target)) continue;
        const stat = yield* fs.lstat(target);
        if (stat.type === "SymbolicLink") continue;
        if ((yield* fs.realPath(target)) !== target) continue;
        if (stat.type === "Directory" && rotatedLogs) {
          yield* visit(target);
        } else if (stat.type === "File" && (!rotatedLogs || /\.(?:log|ndjson)\.\d+$/.test(name))) {
          const modified = Option.getOrNull(stat.mtime);
          if (modified !== null && modified.getTime() < now - days * DAY_MS) {
            const current = (yield* settingsService.getSettings).storageCleanup;
            if ((rotatedLogs ? current.logsAfterDays : current.browserArtifactsAfterDays) !== days)
              return;
            yield* fs.remove(target);
            removed.files++;
            removed.bytes += Number(stat.size);
          }
        }
      }
    });
    yield* visit(realRoot);
    return removed;
  });

  const releaseQueueSummary = readWorktreeReleaseQueueHealth(config.stateDir, config.dbPath).pipe(
    Effect.map(summarizeWorktreeReleaseQueue),
    Effect.catch((error) =>
      Effect.logWarning("Could not check worktree release queue health", { error }).pipe(
        Effect.as(undefined),
      ),
    ),
  );
  const reportRef = yield* SubscriptionRef.make<StorageCleanupReport | null>(null);
  const publishQueueSummary = Effect.fnUntraced(function* (
    summary: NonNullable<StorageCleanupReport["worktreeReleaseQueue"]>,
  ) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    yield* SubscriptionRef.update(reportRef, (current): StorageCleanupReport | null => {
      if (current && !current.queueOnly) return { ...current, worktreeReleaseQueue: summary };
      if (summary.pendingCount === 0) return null;
      return {
        trigger: "automatic",
        startedAt: checkedAt,
        finishedAt: checkedAt,
        entries: [],
        counts: { removed: 0, kept: 0, failed: 0 },
        bytesFreed: 0,
        omittedCount: 0,
        queueOnly: true,
        worktreeReleaseQueue: summary,
      };
    });
  });
  const initialQueue = yield* releaseQueueSummary;
  if (initialQueue) yield* publishQueueSummary(initialQueue);
  const cleanCheckpointRefs = Effect.fn("StorageCleanup.cleanCheckpointRefs")(function* () {
    // Forks display their source history even after its thread is deleted. Keep
    // that ancestry, including deleted intermediate forks and archived children.
    const rows = yield* sql<{
      threadId: string;
      worktreePath: string | null;
      workspaceRoot: string | null;
      scopeId: string | null;
      cwd: string | null;
    }>`
      WITH RECURSIVE retained_checkpoint_threads(thread_id) AS (
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
        UNION
        SELECT json_extract(t.payload_json, '$.forkedFrom.threadId')
        FROM orchestration_v2_projection_threads t
        JOIN retained_checkpoint_threads retained ON retained.thread_id = t.thread_id
        WHERE json_extract(t.payload_json, '$.forkedFrom.type') = 'run'
      )
      SELECT t.thread_id AS "threadId",
        json_extract(t.payload_json, '$.worktreePath') AS "worktreePath",
        p.workspace_root AS "workspaceRoot", s.scope_id AS "scopeId",
        json_extract(s.payload_json, '$.cwd') AS cwd
      FROM orchestration_v2_projection_threads t
      LEFT JOIN projection_projects p ON p.project_id = t.project_id
      LEFT JOIN orchestration_v2_projection_checkpoint_scopes s ON s.thread_id = t.thread_id
      WHERE t.deleted_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM retained_checkpoint_threads WHERE thread_id = t.thread_id)
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox e
          WHERE e.thread_id = t.thread_id AND e.status IN ('pending', 'running')
        )
    `.pipe(NodeSqliteClient.readOnly);
    const targets = new Map<string, Set<string>>();
    for (const row of rows) {
      // Derive ownership from tombstones, never from absence in this database:
      // another T3 home can own refs in the same Git repository.
      const prefixes = [`refs/t3/checkpoints/${Base64Url.encode(row.threadId)}/turn/`];
      if (row.scopeId !== null) {
        prefixes.push(
          (yield* checkpointRefForScopeOrdinal({
            scopeId: CheckpointScopeId.make(row.scopeId),
            ordinalWithinScope: 0,
          })).slice(0, -1),
        );
      }
      // A worktree may already be gone; its refs live in the shared repository.
      for (const cwd of [row.cwd, row.worktreePath, row.workspaceRoot]) {
        if (cwd === null) continue;
        const key = path.resolve(cwd);
        const owned = targets.get(key) ?? new Set<string>();
        for (const prefix of prefixes) owned.add(prefix);
        targets.set(key, owned);
      }
    }
    const repositories = new Map<string, { cwd: string; prefixes: Set<string> }>();
    for (const [cwd, prefixes] of targets) {
      yield* Effect.gen(function* () {
        if (!(yield* fs.exists(cwd))) return;
        const result = yield* git.execute({
          operation: "StorageCleanup.checkpointRepository",
          cwd,
          args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
          allowNonZeroExit: true,
        });
        if (result.exitCode !== 0) return;
        const commonDir = yield* fs.realPath(result.stdout.trim());
        const repository = repositories.get(commonDir) ?? { cwd, prefixes: new Set<string>() };
        for (const prefix of prefixes) repository.prefixes.add(prefix);
        repositories.set(commonDir, repository);
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("checkpoint repository inspection failed", { cause }),
        ),
      );
    }
    for (const [commonDir, { cwd, prefixes }] of repositories) {
      yield* Effect.gen(function* () {
        yield* CheckpointCaptureIndex.removeForScopes(fs, path, commonDir, prefixes);
        const result = yield* git.execute({
          operation: "StorageCleanup.listCheckpointRefs",
          cwd,
          args: [
            "for-each-ref",
            "--format=%(refname)",
            "refs/t3/checkpoints/",
            "refs/t3/orchestration-v2/checkpoints/",
          ],
          maxOutputBytes: 16 * 1024 * 1024,
        });
        const refs = result.stdout.split("\n").filter((ref) => {
          const ordinalStart = ref.lastIndexOf("/") + 1;
          return (
            prefixes.has(ref.slice(0, ordinalStart)) &&
            /^(0|[1-9]\d*)$/.test(ref.slice(ordinalStart))
          );
        });
        let removed = 0;
        yield* Effect.gen(function* () {
          for (let start = 0; start < refs.length; start += CHECKPOINT_REF_DELETE_BATCH_SIZE) {
            const batch = refs.slice(start, start + CHECKPOINT_REF_DELETE_BATCH_SIZE);
            yield* git.execute({
              operation: "StorageCleanup.deleteCheckpointRefs",
              cwd,
              // Remove a symbolic checkpoint itself, never its branch/tag target.
              args: ["update-ref", "--no-deref", "-z", "--stdin"],
              stdin: batch.map((ref) => `delete ${ref}\0\0`).join(""),
            });
            removed += batch.length;
          }
        }).pipe(
          Effect.ensuring(
            Effect.suspend(() =>
              removed === 0
                ? Effect.void
                : Effect.logInfo("storage cleanup removed checkpoint refs", {
                    refCount: removed,
                    remainingCount: refs.length - removed,
                  }),
            ),
          ),
        );
      }).pipe(
        Effect.catch((cause) => Effect.logWarning("checkpoint ref cleanup failed", { cause })),
      );
    }
  });
  // Only deleted threads' worktrees wait on session stops: any stop while one waits, or a stop inside one kept for another reason.
  // A deletion stays pending until a sweep that started after it finishes.
  let deletedWorktreeWaits = true;
  let keptDeletedWorktrees: ReadonlyArray<string> = [];
  let deletions = 0;
  let sweptDeletions = 0;
  const sweep = Effect.fn("StorageCleanup.sweep")(function* (
    trigger: StorageCleanupReport["trigger"],
    requestsOnly = false,
  ) {
    const deletionsAtStart = deletions;
    const now = yield* Clock.currentTimeMillis;
    const serverSettings = yield* settingsService.getSettings;
    const settings = serverSettings.storageCleanup;
    const entries: StorageCleanupReportEntry[] = [];
    if (!requestsOnly) {
      yield* cleanCheckpointRefs().pipe(
        Effect.catch((cause) => Effect.logWarning("checkpoint ref cleanup failed", { cause })),
      );
      yield* retryLeftovers(entries).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            entries.push({
              kind: "worktree",
              outcome: "failed",
              reason: `Could not read the record of leftover git metadata: ${cleanupFailureReason(error)}`,
              path: leftoversPath,
              projectPath: null,
              threadId: null,
              threadTitle: null,
              bytes: null,
              files: null,
            });
            yield* Effect.logWarning("storage cleanup could not read leftover git metadata", {
              error,
            });
          }),
        ),
      );
    }
    const deletedWorktrees = yield* cleanWorktrees(
      serverSettings,
      now,
      entries,
      requestsOnly,
      trigger,
    ).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          entries.push({
            kind: "worktree",
            outcome: "failed",
            reason: cleanupFailureReason(error),
            path: null,
            projectPath: null,
            threadId: null,
            threadTitle: null,
            bytes: null,
            files: null,
          });
          yield* Effect.logWarning("worktree cleanup failed", { error });
          return { waiting: true, kept: [] };
        }),
      ),
    );
    if (!requestsOnly) {
      deletedWorktreeWaits = deletedWorktrees.waiting;
      keptDeletedWorktrees = deletedWorktrees.kept;
      sweptDeletions = deletionsAtStart;
    }
    for (const category of [
      {
        kind: "browser-artifacts" as const,
        root: config.browserArtifactsDir,
        days: settings.browserArtifactsAfterDays,
        label: "browser artifacts",
      },
      {
        kind: "logs" as const,
        root: config.logsDir,
        days: settings.logsAfterDays,
        label: "rotated logs",
      },
    ]) {
      if (requestsOnly || category.days === null) continue;
      const removed = { files: 0, bytes: 0 };
      yield* cleanFiles(category.root, category.days, now, category.kind === "logs", removed).pipe(
        Effect.map(({ files, bytes }) =>
          entries.push({
            kind: category.kind,
            outcome: files > 0 ? "removed" : "kept",
            reason: files === 0 ? "No expired files" : `Removed ${files} ${category.label}`,
            path: null,
            projectPath: null,
            threadId: null,
            threadTitle: null,
            bytes: files > 0 ? bytes : null,
            files: files > 0 ? files : null,
          }),
        ),
        Effect.catch((error) =>
          Effect.gen(function* () {
            entries.push({
              kind: category.kind,
              outcome: "failed",
              reason: cleanupFailureReason(error),
              path: null,
              projectPath: null,
              threadId: null,
              threadTitle: null,
              bytes: removed.files > 0 ? removed.bytes : null,
              files: removed.files > 0 ? removed.files : null,
            });
            yield* Effect.logWarning("storage file cleanup failed", { kind: category.kind, error });
          }),
        ),
      );
    }
    const counts = { removed: 0, kept: 0, failed: 0 };
    let bytesFreed = 0;
    for (const entry of entries) {
      counts[entry.outcome]++;
      if (entry.outcome !== "kept") bytesFreed += entry.bytes ?? 0;
    }
    const priority = (entry: StorageCleanupReportEntry) =>
      entry.outcome === "failed"
        ? 0
        : entry.outcome === "removed"
          ? 1
          : entry.kind === "worktree" && entry.threadId === null
            ? 2
            : 3;
    const releaseQueue = yield* releaseQueueSummary;
    const latestReport: StorageCleanupReport = {
      trigger,
      startedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      finishedAt: DateTime.formatIso(yield* DateTime.now),
      entries: entries.sort((a, b) => priority(a) - priority(b)).slice(0, REPORT_ENTRY_LIMIT),
      counts,
      ...(releaseQueue && { worktreeReleaseQueue: releaseQueue }),
      bytesFreed,
      omittedCount: Math.max(0, entries.length - REPORT_ENTRY_LIMIT),
    };
    yield* SubscriptionRef.set(reportRef, latestReport);
    return latestReport;
  });
  const automaticSweepQueued = yield* Ref.make(false);
  const worker = yield* makeDrainableWorker(
    (
      completion:
        | Deferred.Deferred<StorageCleanupReport, ServerSettingsError>
        | "release"
        | undefined,
    ) =>
      (completion === undefined ? Ref.set(automaticSweepQueued, false) : Effect.void).pipe(
        Effect.andThen(
          sweep(
            completion === undefined || completion === "release" ? "automatic" : "manual",
            completion === "release",
          ),
        ),
        Effect.exit,
        Effect.flatMap((exit) =>
          completion === undefined || completion === "release"
            ? exit.pipe(
                Effect.asVoid,
                Effect.catchCause((cause) =>
                  Effect.logWarning("storage cleanup failed", { cause }),
                ),
              )
            : Deferred.done(completion, exit).pipe(Effect.asVoid),
        ),
      ),
  );
  const requestSweep = Ref.getAndSet(automaticSweepQueued, true).pipe(
    Effect.flatMap((queued) => (queued ? Effect.void : worker.enqueue(undefined))),
  );
  const runNow = Effect.gen(function* () {
    const completion = yield* Deferred.make<StorageCleanupReport, ServerSettingsError>();
    yield* worker.enqueue(completion);
    return yield* Deferred.await(completion);
  });

  const start = Effect.fn("StorageCleanup.start")(function* () {
    const unsubscribe = yield* terminals.subscribeMetadata((event) =>
      Effect.sync(() => {
        if (event.type === "snapshot") {
          liveTerminals.clear();
          for (const terminal of event.terminals) noteTerminal(terminal);
        } else if (event.type === "upsert") {
          noteTerminal(event.terminal);
        } else {
          const threadTerminals = liveTerminals.get(event.threadId);
          threadTerminals?.delete(event.terminalId);
          if (threadTerminals?.size === 0) liveTerminals.delete(event.threadId);
        }
      }),
    );
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    const changes = yield* settingsService.subscribeChanges;
    const events = engine.streamDomainEvents;
    let lastSettings = yield* settingsService.getSettings.pipe(Effect.orDie);
    yield* forkParked(
      requestSweep.pipe(
        Effect.andThen(worker.drain),
        Effect.repeat(Schedule.spaced("1 hour")),
        Effect.asVoid,
      ),
    );
    // A request can arrive after its final event or while the server is stopped.
    yield* forkParked(
      ownershipStore.listPendingReleases().pipe(
        Effect.flatMap((pending) =>
          pending.length
            ? worker.enqueue("release").pipe(Effect.andThen(worker.drain))
            : Effect.void,
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("worktree release queue inspection failed", { cause }),
        ),
        Effect.repeat(Schedule.spaced("1 minute")),
      ),
    );
    yield* forkParked(
      releaseQueueSummary.pipe(
        Effect.flatMap((summary) =>
          Effect.gen(function* () {
            if (!summary) return;
            yield* publishQueueSummary(summary);
            if (summary.staleCount > 0)
              yield* Effect.logWarning(
                "Worktree releases have been pending for at least 24 hours",
                summary,
              );
          }),
        ),
        Effect.repeat(Schedule.spaced("1 hour")),
      ),
    );
    yield* forkParked(
      Stream.runForEach(changes, (settings) => {
        if (
          Equal.equals(settings.storageCleanup, lastSettings.storageCleanup) &&
          Equal.equals(settings.worktreeCleanup, lastSettings.worktreeCleanup) &&
          sameProjectWorktreePolicies(settings, lastSettings)
        )
          return Effect.void;
        lastSettings = settings;
        return requestSweep;
      }),
    );
    yield* forkParked(
      Stream.runForEach(events, (event) => {
        if (event.type === "thread.deleted") deletions++;
        else if (
          event.type !== "provider-session.updated" ||
          (event.payload.status !== "stopped" && event.payload.status !== "error")
        )
          return Effect.void;
        else if (!deletedWorktreeWaits && deletions === sweptDeletions) {
          const cwd = pathKey(event.payload.cwd);
          if (
            !keptDeletedWorktrees.some(
              (worktreePath) => pathKey(worktreePath) === cwd || inside(worktreePath, cwd),
            )
          )
            return Effect.void;
        }
        if (event.type === "thread.deleted") return requestSweep;
        if (!anyWorktreePolicy(lastSettings, (rules) => rules.worktreeOnDelete)) return Effect.void;
        return event.type === "provider-session.updated" && event.payload.status === "error"
          ? providerSessions
              .isLive(event.payload.id)
              .pipe(Effect.flatMap((live) => (live ? Effect.void : requestSweep)))
          : requestSweep;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Storage cleanup event stream failed", { cause }),
        ),
      ),
    );
  });
  yield* start();
  return StorageCleanup.of({
    runNow,
    latestReport: SubscriptionRef.get(reportRef),
    reports: SubscriptionRef.changes(reportRef),
    drain: worker.drain,
  });
});

export const layer = Layer.effect(StorageCleanup, make).pipe(
  Layer.provide(ThreadCommandExecutor.layer),
);
