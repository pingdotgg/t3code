// oxlint-disable effecttsgo/node-builtin-import -- readdir withFileTypes returns Dirents, which Effect's readDirectory does not
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as WorkspaceCleanup from "./workspace/WorkspaceCleanup.ts";
import * as ManagedWorktrees from "./workspace/ManagedWorktrees.ts";
import * as WorkspaceRepositoryResolver from "./workspace/WorkspaceRepositoryResolver.ts";
import {
  CheckpointScopeId,
  DEFAULT_TERMINAL_ID,
  GitCommandError,
  ManagedWorktreeError,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ProviderSessionJson,
  StorageCleanupReportEntry,
  ThreadId,
  trimAsciiWhitespace,
} from "@t3tools/contracts";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type {
  OrchestrationV2ThreadShell,
  ProjectId,
  ServerSettings,
  ServerSettingsError,
  TerminalSummary,
  WorktreeCleanupRules,
  WorkspaceRootBinding,
  StorageCleanupReport,
  TaskFolder,
} from "@t3tools/contracts";
import { routineSpan } from "@t3tools/shared/observability";
import { resolveProjectSettings, resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { isMainOrMasterBranch } from "@t3tools/shared/git";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { resolveWorktreeT3Home } from "@t3tools/shared/devHome";
import { makeDrainableWorker, type DrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import type { PlatformError } from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { parse as parseYaml } from "yaml";

import { BOT_FOLDER } from "./assistant/botCharter.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as ServerConfig from "./config.ts";
import * as GitManager from "./git/GitManager.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import { sourceControlDefinitions } from "./sourceControl/sourceControlDefinitions.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import { scratchFolderRoot } from "./project/ManagedProjectFolders.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import { checkpointRefForScopeOrdinal } from "./orchestration-v2/CheckpointService.ts";
import { providerThreadLogPath } from "./provider/EventNdjsonLogger.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import { threadHasQueuedTurnStart } from "./orchestration-v2/ThreadSettlementService.ts";
import { MAX_OVERDUE_ARM_MS } from "./orchestration-v2/usageLimitRecovery.ts";
import * as WorktreeBranchSync from "./orchestration-v2/WorktreeBranchSync.ts";
import { forkParked } from "./serverActivation.ts";
import * as Settings from "./serverSettings.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import {
  isGeneratedWorkspaceContainer,
  isFilesystemRoot,
  managedWorktreesDirectories,
} from "./worktreesDirectory.ts";
import * as CheckpointCaptureIndex from "./vcs/checkpointCaptureIndex.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import { isNonRepositoryGitStderr } from "./vcs/GitVcsDriverCore.ts";
import { worktreeStartShaConfigKey } from "./vcs/worktreeBranchConfig.ts";
import { type Gitlink, makeWorktreeFileInspection } from "./vcs/worktreeFileInspection.ts";
import {
  isLinkedWorktree,
  removeLinkedWorktree,
  WORKTREE_REMOVE_TIMEOUT_MS,
} from "./vcs/worktreeRemoval.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import {
  withGitWorktreeRegistrationLeases,
  withWorkspaceLease,
} from "./workspace/workspaceLease.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { isNetworkPath, isWslSharePath } from "@t3tools/shared/path";

const decodeCleanupSnapshot = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optionalKey(Schema.String),
      threads: Schema.Array(Schema.Struct({ id: ThreadId })),
      resources: Schema.Array(
        Schema.Struct({
          branch: Schema.optionalKey(Schema.NullOr(Schema.String)),
          ref: Schema.optionalKey(Schema.String),
          identity: Schema.optionalKey(
            Schema.Struct({
              checkoutRoot: Schema.optionalKey(Schema.String),
              gitDir: Schema.optionalKey(Schema.String),
              commonDir: Schema.optionalKey(Schema.String),
            }),
          ),
        }),
      ),
    }),
  ),
);
const decodeCleanupPreparation = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optionalKey(Schema.String),
      resources: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            path: Schema.optionalKey(Schema.String),
            branch: Schema.optionalKey(Schema.NullOr(Schema.String)),
            source: Schema.optionalKey(
              Schema.Struct({
                identity: Schema.optionalKey(
                  Schema.Struct({
                    commonDir: Schema.optionalKey(Schema.String),
                  }),
                ),
              }),
            ),
          }),
        ),
      ),
    }),
  ),
);
const decodeCleanupThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJson),
);
const decodeCleanupSession = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJson),
);
const decodeWorktreeLeftovers = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        adminDir: Schema.String,
        entry: StorageCleanupReportEntry,
        leasePath: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
);
// pnpm 11 writes this file as JSON, older versions as YAML.
const decodePnpmModulesManifest = Schema.decodeUnknownEffect(
  Schema.Struct({
    storeDir: Schema.String,
    virtualStoreDir: Schema.optional(Schema.String),
  }),
);

class PnpmModulesManifestParseError extends Schema.TaggedError<
  PnpmModulesManifestParseError,
  { readonly brand: unique symbol }
>()("PnpmModulesManifestParseError", { cause: Schema.Defect() }) {
  override get message(): string {
    return "Could not parse the pnpm modules manifest.";
  }
}

class WorktreeDirectoryReadError extends Schema.TaggedError<
  WorktreeDirectoryReadError,
  { readonly brand: unique symbol }
>()("WorktreeDirectoryReadError", { cause: Schema.Defect() }) {
  override get message(): string {
    return "Could not read a worktree directory.";
  }
}

const DAY_MS = 86_400_000;
/** Total provider log bytes retained; older files are reclaimed above this. */
const PROVIDER_LOGS_MAX_TOTAL_BYTES = 128 * 1024 * 1024;
/** Recent logs stay even above the quota; above EventNdjsonLogger's idle sink window. */
const PROVIDER_LOGS_RECENT_GRACE_MS = 60 * 60 * 1_000;
/** A truncated merged-PR listing cannot prove absence for this long before re-querying. */
const UNMERGED_BRANCH_PR_CACHE_TTL_MS = 6 * 60 * 60 * 1_000;
/** Unmerged per-branch PR lookups stay cached across rapid automatic sweeps until SHA/merge/manual refresh. */
const RECENT_UNMERGED_BRANCH_PR_CACHE_TTL_MS = 15 * 60 * 1_000;
/** Repository merged-PR listings stay cached across rapid automatic sweeps until TTL, merge, or manual refresh. */
const MERGED_PR_BRANCHES_CACHE_TTL_MS = 15 * 60 * 1_000;
/** Remote main/master head SHAs stay cached across rapid automatic sweeps until TTL, merge, or manual refresh. */
const REMOTE_MAIN_HEADS_CACHE_TTL_MS = 2 * 60 * 1_000;
const REMOTE_DEFAULT_BRANCH_CACHE_TTL_MS = 6 * 60 * 60 * 1_000;
const MAX_UNMERGED_BRANCH_PR_CACHE_ENTRIES = 2_048;
const MAX_MERGED_PR_BRANCHES_CACHE_ENTRIES = 256;
const MAX_REMOTE_MAIN_HEADS_CACHE_ENTRIES = 256;
const MAX_AUTOMATIC_BRANCH_PR_LOOKUPS_PER_REPOSITORY = 32;
const MAX_REMOTE_DEFAULT_BRANCH_CACHE_ENTRIES = 256;
const MERGED_BRANCH_PROJECT_CONCURRENCY = 4;
const formatDays = (count: number | null) => (count === 1 ? "1 day" : `${count} days`);
// Give settle scripts time to open terminals that protect the worktree.
const SETTLE_SCRIPT_GRACE_MS = 60_000;
// Worktree creation can precede its thread row, including review-guide checkouts.
const ORPHAN_WORKTREE_GRACE_MS = 60 * 60 * 1_000;
export const PERIODIC_SWEEP_INTERVAL = Duration.minutes(30);
// Let server startup settle before the first automatic sweep so cold-start reads are not competing.
export const AUTOMATIC_SWEEP_STARTUP_DELAY = Duration.seconds(75);
/** Overrides the first automatic sweep delay, e.g. tests that need an immediate startup sweep. */
export class StorageCleanupStartupDelay extends Context.Reference<Duration.Duration>(
  "t3/storageCleanupStartupDelay",
  { defaultValue: () => AUTOMATIC_SWEEP_STARTUP_DELAY },
) {}
// A sweep that takes this long defers the next automatic sweep for as long again,
// capped, so a slow background sweep cannot run back to back at full load.
const AUTOMATIC_SWEEP_COOLDOWN_TRIGGER_MS = 5_000;
const AUTOMATIC_SWEEP_MAX_COOLDOWN_MS = 10 * 60_000;
/** Millisecond delay for a non-negative monotonic-clock difference (well inside Number's range). */
const nanosToMillis = (nanos: bigint): number => Number(nanos) / 1_000_000;

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

// Terminal history names mirror `terminal/Manager.ts`; the two encodings never collide.
const terminalHistoryThreadParts = (threadId: string): [string, string] => [
  `terminal_${Base64Url.encode(threadId)}`,
  `terminal_sha256.${NodeCrypto.createHash("sha256").update(threadId).digest("base64url")}`,
];
const legacyTerminalThreadPart = (threadId: string) => threadId.replace(/[^a-zA-Z0-9._-]/g, "_");
const hasLegacyTerminalHistoryName = (threadId: string) =>
  !legacyTerminalThreadPart(threadId).toLowerCase().startsWith("terminal_");
const terminalHistoryFileName = (threadPart: string, terminalPart: string | null) =>
  terminalPart === null ? `${threadPart}.log` : `${threadPart}_${terminalPart}.log`;
const REPORT_ENTRY_LIMIT = 200;
const WORKTREE_BYTES_ENTRY_LIMIT = 2_000_000;
const isGitCommandError = Schema.is(GitCommandError);
const isManagedWorktreeError = Schema.is(ManagedWorktreeError);

function cleanupFailureReason(error: { readonly message: string }) {
  return isGitCommandError(error)
    ? `${error.command}: ${error.detail.split(/\r?\n/)[0]}${error.reason ? ` (${error.reason})` : ""}`
    : (error.message.split(/\r?\n/)[0] ?? error.message);
}

function reclaimableFileBytes(stat: FileSystem.File.Info) {
  // Removing a shared hardlink leaves its blocks allocated.
  if (Option.getOrElse(stat.nlink, () => 1n) !== 1n) return 0;
  return Option.match(stat.blocks, {
    onNone: () => Number(stat.size),
    onSome: (blocks) => Number(blocks * 512n),
  });
}

type ParsedGitHead =
  | { readonly kind: "symbolic"; readonly ref: string }
  | { readonly kind: "detached" };

const parseGitHeadFile = (content: string): ParsedGitHead | null => {
  const trimmed = trimAsciiWhitespace(content);
  if (trimmed.startsWith("ref:")) {
    const target = trimAsciiWhitespace(trimmed.slice("ref:".length));
    // Reftable sentinels and non-branch symbolic refs fall back to recursive git symbolic-ref.
    return target.startsWith("refs/heads/") &&
      target.length > "refs/heads/".length &&
      target !== "refs/heads/.invalid" &&
      !/[\r\n]/.test(target)
      ? { kind: "symbolic", ref: target }
      : null;
  }
  return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(trimmed) ? { kind: "detached" } : null;
};

const worktreeCleanupEnabled = (rules: WorktreeCleanupRules) =>
  rules.worktreeAfterDays !== null ||
  rules.worktreeSettledAfterDays !== null ||
  rules.worktreeSubagentSettledAfterDays !== null ||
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
  ].every(
    (projectId) =>
      Equal.equals(
        left.projectSettingsOverrides[projectId as ProjectId]?.worktreeCleanup,
        right.projectSettingsOverrides[projectId as ProjectId]?.worktreeCleanup,
      ) &&
      left.projectSettingsOverrides[projectId as ProjectId]?.autoDeleteMergedBranches ===
        right.projectSettingsOverrides[projectId as ProjectId]?.autoDeleteMergedBranches,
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
function storageCleanupActivityAt(thread: OrchestrationV2ThreadShell): number {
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

/** Only a complete subagent or side chat chain within this worktree shares ownership. */
function worktreeOwner<T extends Pick<OrchestrationV2ThreadShell, "id" | "lineage">>(
  threads: ReadonlyArray<T>,
) {
  if (threads.length === 1) return threads[0];
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const tops = threads.filter((thread) => !byId.has(thread.lineage.parentThreadId!));
  if (tops.length !== 1) return undefined;
  const owner = tops[0]!;
  for (const thread of threads) {
    let current = thread;
    const seen = new Set<string>();
    while (current.id !== owner.id) {
      if (
        seen.has(current.id) ||
        (current.lineage.relationshipToParent !== "subagent" &&
          current.lineage.sideChat !== true) ||
        current.lineage.rootThreadId !== owner.lineage.rootThreadId
      )
        return undefined;
      seen.add(current.id);
      const parent = byId.get(current.lineage.parentThreadId!);
      if (parent === undefined) return undefined;
      current = parent;
    }
  }
  return owner;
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

/**
 * Returns the full ancestor chain up to the owning non-subagent root when an isolated
 * subagent and all of its ancestors are idle and the root itself has settled or archived.
 */
function subagentRootSettledAt(
  thread: OrchestrationV2ThreadShell,
  byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
  now: number,
  settings: LimitRecoverySettings,
): {
  readonly chain: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly settledAt: number;
} | null {
  const finishTimestamp = (member: OrchestrationV2ThreadShell) =>
    member.settledAt !== null
      ? DateTime.toEpochMillis(member.settledAt)
      : member.archivedAt !== null
        ? DateTime.toEpochMillis(member.archivedAt)
        : null;
  if (
    thread.lineage.relationshipToParent !== "subagent" ||
    thread.settledOverride === "active" ||
    thread.pinnedAt != null
  )
    return null;
  const chain: OrchestrationV2ThreadShell[] = [thread];
  let latestSettledAt = finishTimestamp(thread);
  let current = thread;
  while (current.lineage.relationshipToParent === "subagent") {
    if (current.settledOverride === "active" || current.pinnedAt != null) return null;
    const parentId = current.lineage.parentThreadId;
    if (parentId === null) return null;
    const parent = byId.get(parentId);
    if (
      parent === undefined ||
      chain.some((member) => member.id === parent.id) ||
      parent.projectId !== thread.projectId ||
      parent.lineage.rootThreadId !== thread.lineage.rootThreadId ||
      !threadIdle(parent, now, settings)
    )
      return null;
    chain.push(parent);
    const parentFinishedAt = finishTimestamp(parent);
    if (parentFinishedAt !== null) {
      latestSettledAt =
        latestSettledAt === null ? parentFinishedAt : Math.max(latestSettledAt, parentFinishedAt);
    }
    current = parent;
  }
  if (current.settledOverride === "active" || current.pinnedAt != null) return null;
  const rootFinishedAt = finishTimestamp(current);
  if (rootFinishedAt === null) return null;
  latestSettledAt =
    latestSettledAt === null ? rootFinishedAt : Math.max(latestSettledAt, rootFinishedAt);
  return { chain, settledAt: latestSettledAt };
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
    /** T3 checked this pull request out onto the branch, under a fork-safe name. */
    readonly checkedOut?: boolean;
  },
): boolean {
  return (
    pullRequest?.state === "merged" &&
    (worktree.integrated ||
      ((pullRequest.headRef === worktree.branch || worktree.checkedOut === true) &&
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

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* Settings.ServerSettingsService;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const workspaceCleanup = yield* WorkspaceCleanup.WorkspaceCleanup;
  const managedWorktrees = yield* ManagedWorktrees.ManagedWorktrees;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const gitManager = yield* GitManager.GitManager;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const reconcileBranch = yield* WorktreeBranchSync.makeReconcile;
  const terminals = yield* TerminalManager.TerminalManager;
  const pendingSettleScripts = yield* PendingSettleScripts.PendingSettleScripts;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const liveTerminals = new Map<string, Map<string, TerminalSummary>>();
  const noteTerminal = (terminal: TerminalSummary) => {
    const threadTerminals =
      liveTerminals.get(terminal.threadId) ?? new Map<string, TerminalSummary>();
    threadTerminals.set(terminal.terminalId, terminal);
    liveTerminals.set(terminal.threadId, threadTerminals);
  };
  const orphanSizes = new Map<string, number | null>();
  // Pull request lookups shared by worktree and branch cleanup within one sweep.
  const sweepPullRequests = new Map<string, GitManager.GitBranchPullRequest | null>();
  // Default remote-tracking ref refreshes shared by branch and worktree cleanup within one sweep.
  // Failures are cached too, so one broken repository costs one fetch per sweep.
  const sweepRefreshedDefaultRefs = new Map<string, Exit.Exit<void, GitCommandError>>();
  const sweepRemoteHeads = new Map<string, string>();
  const nextPrBranch = new Map<string, string>();
  const sweepMergedCommitsByBase = new Map<string, ReadonlySet<string>>();
  // Unmerged (repo, branch, sha) PR proofs reused across automatic sweeps until TTL, merge, or manual run.
  const unmergedBranchPrCache = new Map<
    string,
    {
      readonly common: string;
      readonly projectId: ProjectId;
      readonly branch: string;
      readonly checkedAt: number;
      readonly expiresAt: number;
      readonly seenInMergedPrList: boolean;
    }
  >();
  // Unmerged (repo, commit) PR proofs reused across automatic sweeps until TTL, merge, or manual run.
  const unmergedCommitPrCache = new Map<
    string,
    {
      readonly pullRequest: GitManager.GitBranchPullRequest | null;
      readonly checkedAt: number;
      readonly expiresAt: number;
    }
  >();
  // Merged-PR branch listings per repository reused across automatic sweeps until TTL, merge, or manual run.
  const mergedPrBranchesCache = new Map<
    string,
    {
      readonly common: string;
      readonly projectId: ProjectId;
      readonly branches: ReadonlySet<string>;
      readonly truncated: boolean;
      readonly checkedAt: number;
      readonly expiresAt: number;
    }
  >();
  // Remote main/master head SHAs per repository/remote reused across rapid automatic sweeps until TTL, merge, or manual run.
  const remoteMainHeadsCache = new Map<
    string,
    {
      readonly common: string;
      readonly projectId: ProjectId;
      readonly defaultHead: string | undefined;
      readonly remoteHeads: ReadonlyMap<string, string | null>;
      readonly checkedAt: number;
      readonly expiresAt: number;
    }
  >();
  // Remote HEAD symref lookups reused across automatic sweeps when refs/remotes/<remote>/HEAD is absent.
  const remoteDefaultBranchCache = new Map<
    string,
    {
      readonly branch: string;
      readonly checkedAt: number;
      readonly expiresAt: number;
    }
  >();

  const pathKey = (target: string) => path.resolve(target);
  const inside = (root: string, target: string) => {
    const relative = path.relative(pathKey(root), pathKey(target));
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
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
      /** Relative paths of checkouts inspected and measured on their own; the walk skips them. */
      nestedCheckouts: ReadonlySet<string> = new Set(),
    ) {
      const root = yield* fs.realPath(worktreePath);
      const skipped = yield* sharedPnpmVirtualStore(root);
      const incomplete = { bytes: null, reason: "worktree could not be fully inspected" };
      // A plain folder is not a checkout, so a repository at its root counts like one below it.
      const repositories = new Set(inspectRepositories === "plain-folder" ? [] : [pathKey(root)]);
      const ownCheckouts = new Set(
        Array.from(nestedCheckouts, (checkout) => pathKey(path.join(root, checkout))),
      );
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
          appendTruncationMarker: true,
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
      let directories = 1;
      let bytes = 0;
      let bytesExceeded = false;
      const readDirectoriesOnly = (target: string) =>
        Effect.tryPromise({
          try: () => NodeFSP.readdir(target, { withFileTypes: true }),
          catch: (cause) => new WorktreeDirectoryReadError({ cause }),
        }).pipe(
          Effect.map((dirents) => ({
            target,
            bytes: 0,
            names: dirents.map((entry) => entry.name),
            children: dirents.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
            directoriesOnly: true,
          })),
        );
      while (pending.length > 0) {
        const inspected = yield* Effect.forEach(
          pending.splice(-8),
          // Untraced: this runs once per entry, and a worktree can hold millions.
          Effect.fnUntraced(function* (target) {
            const empty = { target, bytes: 0, names: [], children: [], directoriesOnly: false };
            const inStore = skipped !== null && (target === skipped || inside(skipped, target));
            if (inStore && !inspectRepositories) return empty;
            const stat = yield* fs.lstat(target);
            if (stat.type === "SymbolicLink") return empty;
            if (stat.type === "Directory") {
              // Only directories are walked further, so only they need the symlinked-parent check.
              if ((yield* fs.realPath(target)) !== target) return null;
              if (!inStore && !bytesExceeded) {
                const names = yield* fs.readDirectory(target);
                return { target, bytes: 0, names, children: names, directoriesOnly: false };
              }
              // Excluded from reclaimed bytes; only walk its directories for nested-repo safety.
              return yield* readDirectoriesOnly(target);
            }
            if (bytesExceeded || stat.type !== "File") return empty;
            return { ...empty, bytes: reclaimableFileBytes(stat) };
          }),
          { concurrency: "unbounded" },
        );
        for (const result of inspected) {
          if (result === null) return incomplete;
          if (inspectRepositories && isNestedRepository(result.target, result.names)) {
            const names = yield* Effect.filter(result.names, (name) =>
              name.toLowerCase() === ".git"
                ? Effect.map(isDanglingGitfile(result.target, name), (dangling) => !dangling)
                : Effect.succeed(true),
            );
            if (isNestedRepository(result.target, names))
              return { bytes: null, reason: "contains a nested Git repository" };
          }
          let children = result.children;
          if (!bytesExceeded) {
            bytes += result.bytes;
            entries += result.names.length;
            if (entries > WORKTREE_BYTES_ENTRY_LIMIT) {
              bytesExceeded = true;
              if (!inspectRepositories) return { bytes: null, reason: null };
            }
          }
          if (bytesExceeded) {
            if (!result.directoriesOnly && children.length > 0) {
              children = (yield* readDirectoriesOnly(result.target)).children;
            }
            directories += children.length;
            if (directories > WORKTREE_BYTES_ENTRY_LIMIT) return incomplete;
          }
          for (const name of children) {
            const child = path.join(result.target, name);
            if (!inside(root, child)) return incomplete;
            if (ownCheckouts.size === 0 || !ownCheckouts.has(pathKey(child))) pending.push(child);
          }
        }
      }
      return { bytes: bytesExceeded ? null : bytes, reason: null };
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
    const snapshot = yield* projections.getShellSnapshot().pipe(NodeSqliteClient.readOnly);
    const projects = yield* projectStore.listShells();
    return { projects, threads: [...snapshot.threads, ...snapshot.archivedThreads] };
  });
  type CleanupThreadSnapshot = Effect.Success<ReturnType<typeof readThreads>>;
  type CleanupThreadSnapshotReader = Effect.Effect<
    CleanupThreadSnapshot,
    Effect.Error<ReturnType<typeof readThreads>>
  >;

  const worktreePaths = Effect.fn("StorageCleanup.worktreePaths", { attributes: routineSpan })(
    function* (cwd: string) {
      const resolved = path.resolve(cwd);
      const real = yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
      return [resolved, real];
    },
  );

  const hasTerminal = Effect.fn("StorageCleanup.hasTerminal")(function* (cwd: string) {
    const roots = yield* worktreePaths(cwd);
    for (const terminal of [...liveTerminals.values()].flatMap((entries) => [
      ...entries.values(),
    ])) {
      if (terminal.status !== "starting" && terminal.status !== "running") continue;
      for (const target of [terminal.cwd, terminal.worktreePath]) {
        if (target === null) continue;
        for (const candidate of yield* worktreePaths(target)) {
          if (roots.some((root) => pathKey(candidate) === pathKey(root) || inside(root, candidate)))
            return true;
        }
      }
    }
    return false;
  });

  const containsProjectRoot = Effect.fn("StorageCleanup.containsProjectRoot", {
    attributes: routineSpan,
  })(function* (
    worktreePaths: ReadonlyArray<string>,
    projects: ReadonlyArray<{ readonly workspaceRoot: string }>,
    realPathCache?: Map<string, string>,
  ) {
    const contains = (projectPath: string) =>
      worktreePaths.some(
        (worktreePath) =>
          pathKey(projectPath) === pathKey(worktreePath) || inside(worktreePath, projectPath),
      );
    for (const project of projects) {
      const projectPath = path.resolve(project.workspaceRoot);
      if (contains(projectPath)) return true;
      // Touching a WSL share from Windows goes through WSL, and opens its install prompt once WSL is removed.
      if (isWslSharePath(project.workspaceRoot)) continue;
      let realPath = realPathCache?.get(projectPath);
      if (realPath === undefined) {
        realPath = yield* fs.realPath(projectPath).pipe(Effect.orElseSucceed(() => projectPath));
        realPathCache?.set(projectPath, realPath);
      }
      if (contains(realPath)) return true;
    }
    return false;
  });

  const reportOrphanWorktrees = Effect.fn("StorageCleanup.reportOrphanWorktrees")(function* (
    roots: ReadonlyArray<string>,
    projectPaths: ReadonlyArray<string>,
    entries: StorageCleanupReportEntry[],
    scratchRoot: string | null,
    trigger: StorageCleanupReport["trigger"],
  ) {
    // Matches orchestration_v2_projection_threads_worktree_path_idx (migration 089).
    const threadRows = yield* sql<{ worktreePath: string }>`
      SELECT DISTINCT
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END
          AS "worktreePath"
      FROM orchestration_v2_projection_threads
      WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END
        IS NOT NULL
    `.pipe(NodeSqliteClient.readOnly);
    // A saved removal retains its checkout path for restoration. Only its empty parent may be pruned.
    // Paths belonging solely to deleted threads stay referenced (avoiding duplicate orphan reports)
    // but do not pin empty workspace-<uuid> containers once their checkouts are gone.
    const workspaceRows = yield* sql<{ worktreePath: string; removed: number }>`
      WITH busy(thread_id) AS MATERIALIZED (
        SELECT thread_id FROM orchestration_v2_projection_runs
        WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        UNION SELECT thread_id FROM workspace_restores WHERE stage != 'complete'
        UNION SELECT thread_id FROM orchestration_v2_effect_outbox WHERE status IN ('pending', 'running')
      ), thread_rows(thread_id, is_deleted, worktree_path, revision_id, has_workspace) AS MATERIALIZED (
        SELECT t.thread_id,
          t.deleted_at IS NOT NULL,
          CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.worktreePath') END,
          CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.workspace.id') END,
          CASE WHEN json_valid(t.payload_json)
            THEN json_extract(t.payload_json, '$.workspace') IS NOT NULL
            ELSE 0 END
        FROM orchestration_v2_projection_threads t
      ), live_paths(path) AS MATERIALIZED (
        SELECT worktree_path FROM thread_rows
        WHERE (is_deleted = 0 OR thread_id IN busy) AND worktree_path IS NOT NULL
      ), removed(path) AS (
        SELECT json_extract(r.value, '$.identity.checkoutRoot')
        FROM managed_worktree_snapshots s, json_each(s.payload_json, '$.resources') r
        WHERE json_extract(r.value, '$.removed') = 1 AND json_extract(r.value, '$.restoredIdentity') IS NULL
          AND NOT EXISTS (SELECT 1 FROM json_each(s.payload_json, '$.threads') t WHERE json_extract(t.value, '$.id') IN busy)
        UNION
        SELECT worktree_path FROM thread_rows
        WHERE is_deleted = 1
          AND thread_id NOT IN busy
          AND worktree_path IS NOT NULL
          AND worktree_path NOT IN live_paths
        EXCEPT SELECT json_extract(r.value, '$.path') FROM workspace_preparations p, json_each(p.payload_json, '$.resources') r
        WHERE json_extract(r.value, '$.ready') IS NOT 1 OR p.thread_id IN busy
        EXCEPT SELECT worktree_path FROM thread_rows
          WHERE thread_id IN busy AND worktree_path IS NOT NULL
      ), live_revisions(revision_id) AS (
        SELECT revision_id FROM thread_rows
        WHERE (is_deleted = 0 OR thread_id IN busy) AND revision_id IS NOT NULL
      ), referenced_revisions(revision_id) AS (
        SELECT revision_id FROM thread_rows WHERE revision_id IS NOT NULL
      ), paths(path, active) AS (
        SELECT json_extract(r.value, '$.checkoutRoot'),
          CASE
            WHEN w.revision_id IN live_revisions THEN 1
            WHEN w.revision_id NOT IN referenced_revisions THEN 1
            ELSE 0
          END
          FROM orchestration_v2_projection_workspace_revisions w, json_each(w.payload_json, '$.resources') r
        UNION SELECT json_extract(r.value, '$.path'), 1 FROM workspace_preparations p, json_each(p.payload_json, '$.resources') r
        WHERE json_extract(r.value, '$.ready') IS NOT 1
          OR p.thread_id IN busy
          OR NOT EXISTS (
            SELECT 1 FROM thread_rows t
            WHERE t.thread_id = p.thread_id
              AND (t.is_deleted = 1 OR t.has_workspace = 1)
          )
        UNION SELECT path, 0 FROM removed
      )
      SELECT path AS "worktreePath",
        CASE WHEN MAX(active) = 0 OR path IN removed THEN 1 ELSE 0 END AS removed
      FROM paths
      WHERE path IS NOT NULL
      GROUP BY path
    `.pipe(NodeSqliteClient.readOnly);
    const removedWorktreePaths = new Set(
      workspaceRows
        .filter((row) => typeof row.worktreePath === "string" && row.removed === 1)
        .map((row) => row.worktreePath),
    );
    const rowsByPath = new Map<string, number>();
    for (const { worktreePath } of threadRows) {
      const removed = removedWorktreePaths.has(worktreePath) ? 1 : 0;
      const existing = rowsByPath.get(worktreePath);
      rowsByPath.set(worktreePath, existing === undefined ? removed : Math.min(existing, removed));
    }
    for (const { worktreePath, removed } of workspaceRows) {
      const existing = rowsByPath.get(worktreePath);
      rowsByPath.set(worktreePath, existing === undefined ? removed : Math.min(existing, removed));
    }
    const rows = Array.from(rowsByPath, ([worktreePath, removed]) => ({ worktreePath, removed }));
    const sessionRows = yield* sql<{
      cwd: string;
    }>`SELECT DISTINCT json_extract(payload_json, '$.cwd') AS cwd
      FROM orchestration_v2_projection_provider_sessions WHERE status != 'stopped'`.pipe(
      NodeSqliteClient.readOnly,
    );
    const referenced = new Set<string>();
    const protectedPaths = new Set<string>();
    for (const { worktreePath, removed } of [
      ...rows,
      { worktreePath: yield* HostProcess.WorkingDirectory, removed: 0 },
      ...sessionRows.map(({ cwd }) => ({ worktreePath: cwd, removed: 0 })),
    ]) {
      if (!worktreePath) continue;
      const resolved = path.resolve(worktreePath);
      referenced.add(pathKey(resolved));
      if (!removed) protectedPaths.add(pathKey(resolved));
      if (isWslSharePath(worktreePath)) continue;
      const real = yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
      referenced.add(pathKey(real));
      if (!removed) protectedPaths.add(pathKey(real));
    }
    const referencedAncestors = new Set<string>();
    const protectedAncestors = new Set<string>();
    for (const key of referenced) {
      let ancestor = key;
      while (roots.some((root) => inside(root, ancestor))) {
        ancestor = pathKey(path.dirname(ancestor));
        referencedAncestors.add(ancestor);
        if (protectedPaths.has(key)) protectedAncestors.add(ancestor);
      }
    }
    const resolvedProjects = yield* Effect.forEach(
      yield* Effect.filter(new Set(projectPaths), (target) =>
        isWslSharePath(target)
          ? Effect.succeed(false)
          : fs.exists(path.resolve(target)).pipe(Effect.orElseSucceed(() => true)),
      ),
      (target) => {
        const resolved = path.resolve(target);
        return fs.realPath(resolved).pipe(
          Effect.orElseSucceed(() => resolved),
          Effect.map((realPath) => ({ resolved, realPath })),
        );
      },
    );
    const projectRoots = resolvedProjects.flatMap(({ resolved, realPath }) => [resolved, realPath]);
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
      for (const { name, type } of yield* fs
        .readDirectoryEntries(parent)
        .pipe(Effect.orElseSucceed(() => []))) {
        if (type !== "Directory" && type !== "Unknown") continue;
        const target = path.join(parent, name);
        if (!inside(parent, target) || skipped(target)) continue;
        const directory = yield* Effect.gen(function* () {
          if (pathKey(yield* fs.realPath(target)) !== pathKey(target)) return false;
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
    // Git runs with safe.bareRepository=explicit, so a project without a `.git` entry at its
    // root or any ancestor cannot list worktrees and only records not_a_repository failures.
    const gitRepositoryRoot = Effect.fnUntraced(function* (root: string) {
      let current = path.resolve(root);
      while (true) {
        if (yield* fs.exists(path.join(current, ".git")).pipe(Effect.orElseSucceed(() => false))) {
          return current;
        }
        const parent = path.dirname(current);
        if (parent === current) return null;
        current = parent;
      }
    });
    const readGitRoots = yield* Effect.cached(
      Effect.gen(function* () {
        const gitRoots = new Map<string, string>();
        for (const { realPath } of resolvedProjects) {
          const gitRoot = yield* gitRepositoryRoot(realPath);
          if (gitRoot === null) continue;
          const key = pathKey(gitRoot);
          if (!gitRoots.has(key)) gitRoots.set(key, realPath);
        }
        return [...gitRoots.values()];
      }),
    );
    const readRegistrations = yield* Effect.cached(
      Effect.gen(function* () {
        const matchPath = (physical: string) => {
          const key = pathKey(physical);
          if (
            referenced.has(key) ||
            referencedAncestors.has(key) ||
            projectRoots.some((root) => pathKey(root) === key || inside(physical, root))
          ) {
            return false;
          }
          return roots.some(
            (managedRoot) => inside(managedRoot, physical) && !inProject(physical, managedRoot),
          );
        };
        const results = yield* Effect.forEach(
          yield* readGitRoots,
          (root) => git.listWorktreePaths(root, { matchPath }).pipe(Effect.option),
          { concurrency: MERGED_BRANCH_PROJECT_CONCURRENCY },
        );
        return results.flatMap((result) => Option.getOrElse(result, () => []));
      }),
    );
    // `listWorktreePaths` drops registrations whose checkout no longer resolves, but Git keeps a
    // locked registration at its path even after the checkout moved away. Read the raw list too so
    // an empty directory Git still registers is never pruned.
    const parseWorktreeRegistrations = (stdout: string) => {
      const paths: string[] = [];
      for (const record of stdout.split(/\n\s*\n/)) {
        const lines = record.split("\n").filter((line) => line.length > 0);
        const worktree = lines.find((line) => line.startsWith("worktree "));
        if (worktree === undefined) continue;
        // A prunable record's directory is gone; another checkout may now sit at the same path.
        if (
          lines.some(
            (line) => line === "bare" || line === "prunable" || line.startsWith("prunable "),
          )
        )
          continue;
        paths.push(path.normalize(worktree.slice("worktree ".length)));
      }
      return paths;
    };
    const readRawRegistrations = yield* Effect.cached(
      Effect.gen(function* () {
        const results = yield* Effect.forEach(
          yield* readGitRoots,
          (root) =>
            git
              .execute({
                operation: "StorageCleanup.listWorktreeRegistrations",
                cwd: root,
                args: ["worktree", "list", "--porcelain"],
                appendTruncationMarker: true,
              })
              .pipe(Effect.option),
          { concurrency: MERGED_BRANCH_PROJECT_CONCURRENCY },
        );
        return {
          complete: results.every(
            (result) => Option.isSome(result) && !result.value.stdoutTruncated,
          ),
          paths: results.flatMap((result) =>
            Option.isSome(result) ? parseWorktreeRegistrations(result.value.stdout) : [],
          ),
        };
      }),
    );
    const nestedWorktrees = Effect.fnUntraced(function* (folder: string, managedRoot: string) {
      if (yield* fs.exists(path.join(folder, ".git"))) return [];
      const registered = yield* readRegistrations;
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
          const directoryKey = pathKey(projectDirectory);
          if (referenced.has(directoryKey)) return;
          const gitPath = path.join(projectDirectory, ".git");
          if (yield* fs.exists(gitPath)) {
            if (yield* isLinkedWorktree(projectDirectory)) yield* report(projectDirectory);
            return;
          }
          if (
            isGeneratedWorkspaceContainer(path.basename(projectDirectory)) &&
            !protectedAncestors.has(directoryKey) &&
            !roots.some(
              (root) => pathKey(root) === directoryKey || inside(projectDirectory, root),
            ) &&
            !projectRoots.some(
              (projectRoot) =>
                pathKey(projectRoot) === directoryKey || inside(projectDirectory, projectRoot),
            )
          ) {
            const contents = yield* fs
              .readDirectory(projectDirectory)
              .pipe(Effect.orElseSucceed(() => null));
            if (contents !== null && contents.every((entryName) => entryName === ".DS_Store")) {
              const modified = Option.getOrNull((yield* fs.stat(projectDirectory)).mtime);
              if (
                modified !== null &&
                modified.getTime() <= now - ORPHAN_WORKTREE_GRACE_MS &&
                !(yield* hasTerminal(projectDirectory))
              ) {
                const raw = yield* readRawRegistrations;
                if (
                  !raw.complete ||
                  raw.paths.some(
                    (checkout) =>
                      pathKey(checkout) === directoryKey || inside(projectDirectory, checkout),
                  )
                )
                  return;
                if (contents.includes(".DS_Store")) {
                  const dsStore = path.join(projectDirectory, ".DS_Store");
                  const dsStat = yield* fs.lstat(dsStore).pipe(Effect.orElseSucceed(() => null));
                  if (dsStat?.type === "File") {
                    yield* fs.remove(dsStore).pipe(Effect.ignore);
                  }
                }
                yield* Effect.promise(() =>
                  NodeFSP.rmdir(projectDirectory).then(
                    () => undefined,
                    () => undefined,
                  ),
                );
                return;
              }
            }
          }
          for (const worktreePath of yield* directories(projectDirectory, root)) {
            const nested = yield* nestedWorktrees(worktreePath, root);
            for (const target of nested.length > 0 ? nested : [worktreePath]) yield* report(target);
          }
        }).pipe(Effect.orElseSucceed(() => undefined));
      }
    }
    if (scratchRoot !== null) {
      const botFolderKey = pathKey(path.join(scratchRoot, BOT_FOLDER));
      for (const folder of yield* directories(scratchRoot, null)) {
        if (pathKey(folder) === botFolderKey) continue;
        yield* report(folder, true);
      }
    }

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

  // Avoid statusDetailsLocal, which also diffs and counts for every worktree.
  // Task-folder checkouts pass undefined to accept any branch: no thread branch follows them,
  // and removal keeps branches. "detached" is a detached HEAD on no branch, which only a merged
  // pull request can hold: `mergedHead` is the commit one was found to hold.
  const branchChanged = Effect.fn("StorageCleanup.branchChanged")(function* (
    cwd: string,
    branch: string | null | undefined,
    mergedHead?: string,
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
      return yield* failure(
        result.stderr.trim().split(/\r?\n/)[0]?.slice(0, 1000) || "command failed",
      );
    });
    const operations = [
      "rebase-merge",
      "rebase-apply",
      "MERGE_HEAD",
      "MERGE_AUTOSTASH",
      "BISECT_LOG",
    ];
    const paths = yield* read([
      "rev-parse",
      "--git-path",
      "index",
      "--git-path",
      "HEAD",
      ...operations.flatMap((name) => ["--git-path", name]),
    ]);
    if (paths === null) return true;
    const [index, headPath, ...states] = paths.stdout.trimEnd().split(/\r?\n/);
    if (!index || !headPath || states.length !== operations.length) return true;
    if (yield* fs.exists(`${path.resolve(cwd, index)}.lock`))
      return yield* failure(
        "Git index is locked. Status will resume when the index lock is removed.",
      );
    // Even on a branch, a paused merge can have clean status and hold edits only in its autostash.
    for (const state of states) {
      if (yield* fs.exists(path.resolve(cwd, state))) return true;
    }
    const headContent = yield* fs.readFileString(path.resolve(cwd, headPath)).pipe(Effect.option);
    let parsedHead = Option.isSome(headContent) ? parseGitHeadFile(headContent.value) : null;
    if (parsedHead === null) {
      // Detached HEAD exits 1; full refs avoid shortening when a tag shares the branch name.
      const head = yield* read(["symbolic-ref", "--quiet", "HEAD"], 1);
      if (head === null) return true;
      parsedHead =
        head.exitCode === 0
          ? { kind: "symbolic", ref: trimAsciiWhitespace(head.stdout) }
          : { kind: "detached" };
    }
    // Removal keeps branches but drops a detached HEAD, so only commits held elsewhere are safe.
    if (parsedHead.kind === "detached") {
      const unreachable = yield* read([
        "rev-list",
        "--max-count=1",
        "HEAD",
        "--not",
        "--branches",
        "--remotes",
      ]);
      if (unreachable === null) return true;
      // The first commit listed is HEAD itself: a reachable HEAD has no unreachable ancestor.
      const detachedHead = unreachable.stdout.trim();
      return detachedHead !== "" && detachedHead !== mergedHead && "detached";
    }
    const name = parsedHead.ref.startsWith("refs/heads/")
      ? parsedHead.ref.slice("refs/heads/".length)
      : null;
    return branch !== undefined && name !== branch;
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

  const { localChangesReason, hasSubmoduleFiles, collectGitlinks } =
    yield* makeWorktreeFileInspection;

  // Git removes a worktree whose nested checkout's gitlink is gone only with force. Force only
  // then: status cannot see files inside any other gitlink directory.
  const nestedGitlinksOnly = Effect.fn("StorageCleanup.nestedGitlinksOnly")(function* (
    cwd: string,
    nestedCheckouts: ReadonlySet<string>,
  ) {
    if (nestedCheckouts.size === 0) return false;
    const index = yield* git.execute({
      operation: "StorageCleanup.nestedGitlinks",
      cwd,
      args: ["ls-files", "--stage", "-z"],
      maxOutputBytes: 16 * 1024 * 1024,
      appendTruncationMarker: true,
    });
    if (index.stdoutTruncated) return false;
    let nested = false;
    for (const entry of index.stdout.split("\0")) {
      if (!entry.startsWith("160000 ")) continue;
      const file = entry.slice(entry.indexOf("\t") + 1);
      if (nestedCheckouts.has(file)) nested = true;
      else if (yield* fs.exists(path.join(cwd, file))) return false;
    }
    return nested;
  });

  const submoduleRemoval = Effect.fn("StorageCleanup.submoduleRemoval")(
    function* (
      cwd: string,
      rules: WorktreeCleanupRules,
      gitlinks: Gitlink[],
      nestedCheckouts?: ReadonlySet<string>,
    ) {
      const inspect = (args: string[]) =>
        git.execute({
          operation: "StorageCleanup.submodules",
          cwd,
          args,
          maxOutputBytes: 64 * 1024,
          appendTruncationMarker: true,
        });
      const admin = yield* inspect(["rev-parse", "--absolute-git-dir"]);
      if (admin.stdoutTruncated || admin.stderrTruncated)
        return { force: false, reason: "submodule inspection exceeded the limit" };
      const modules = path.join(admin.stdout.replace(/\n$/, ""), "modules");
      const stored = yield* fs.exists(modules);
      let paths: string[] = [];
      if (stored || (yield* fs.exists(path.join(cwd, ".gitmodules")))) {
        const populated = yield* inspect([
          "submodule",
          "foreach",
          "--recursive",
          "--quiet",
          'printf "%s\\0" "$toplevel/$sm_path"',
        ]);
        if (populated.stdoutTruncated || populated.stderrTruncated)
          return { force: false, reason: "submodule inspection exceeded the limit" };
        paths = populated.stdout.split("\0").filter(Boolean);
      } else if (gitlinks.length === 0) {
        return { force: false, reason: null };
      }
      const pending = [modules];
      for (const submodule of paths) {
        const directory = yield* inspect(["-C", submodule, "rev-parse", "--absolute-git-dir"]);
        if (directory.stdoutTruncated || directory.stderrTruncated)
          return { force: false, reason: "submodule inspection exceeded the limit" };
        pending.push(directory.stdout.replace(/\n$/, ""));
      }
      const visited = new Set<string>();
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
          pending.push(path.join(directory, "modules"));
        } else {
          for (const name of yield* fs.readDirectory(directory))
            pending.push(path.join(directory, name));
        }
      }
      // Check files after walking stored history to shorten the gap before forced removal.
      for (const submodule of paths) {
        const changes = yield* localChangesReason(submodule, rules, undefined, gitlinks);
        if (changes !== null) return { force: false, reason: `submodule ${changes}` };
      }
      const force = stored || paths.length > 0;
      if (gitlinks.length > 0) {
        const root = yield* fs.realPath(cwd);
        // Status and foreach omit files in gitlinks that were never initialized or were deinitialized.
        const populatedPaths = new Set(paths.map(pathKey));
        const unchecked: string[] = [];
        for (const { repository, file } of gitlinks) {
          const submodule = path.resolve(repository === cwd ? root : repository, file);
          if (file.includes("\uFFFD") || !inside(root, submodule))
            return { force: false, reason: "submodules could not be inspected" };
          if (repository === cwd && nestedCheckouts?.has(file)) continue;
          if (!populatedPaths.has(pathKey(submodule)) && (yield* fs.exists(submodule)))
            unchecked.push(submodule);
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
      return { force, reason: null };
    },
    Effect.orElseSucceed(() => ({ force: false, reason: "submodules could not be inspected" })),
  );

  const cleanupGit = Effect.fn("StorageCleanup.cleanupGit")(function* (
    args: ReadonlyArray<string>,
    cwd: string,
  ) {
    const result = yield* git.execute({
      operation: "StorageCleanup.cleanupGit",
      cwd,
      args,
      allowNonZeroExit: true,
      timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
      appendTruncationMarker: true,
    });
    if (result.exitCode !== 0)
      return yield* new GitCommandError({
        operation: "StorageCleanup.cleanupGit",
        command: "git worktree remove",
        cwd,
        detail: result.stderr.trim().split(/\r?\n/)[0]?.slice(0, 1000) || "command failed",
      });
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
      readonly leasePath?: string;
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
    });
    return gitDir.stdout.trim();
  });
  const noteLeftover = Effect.fn("StorageCleanup.noteLeftover")(
    function* (adminDir: string, entry: StorageCleanupReportEntry, leasePath: string) {
      if (entry.path === null || path.basename(path.dirname(adminDir)) !== "worktrees") return;
      // A removal Git refused keeps its checkout, and the next sweep looks at it again.
      if (yield* fs.exists(entry.path).pipe(Effect.orElseSucceed(() => true))) return;
      if (!(yield* fs.exists(adminDir).pipe(Effect.orElseSucceed(() => true)))) return;
      const others = (yield* readLeftovers).filter((leftover) => leftover.adminDir !== adminDir);
      yield* writeLeftovers([...others, { adminDir, entry, leasePath }]);
    },
    Effect.catch((error) =>
      Effect.logWarning("storage cleanup could not record leftover git metadata", { error }),
    ),
  );
  const removeLeftover = Effect.fn("StorageCleanup.removeLeftover")(function* (adminDir: string) {
    if (!(yield* fs.exists(adminDir))) return "missing";
    if (yield* fs.exists(path.join(adminDir, "locked"))) return "locked";
    // Pruning by hand frees the name, and a worktree recreated since may have taken it.
    const gitFile = yield* fs.readFileString(path.join(adminDir, "gitdir")).pipe(
      Effect.map((gitdir) => path.resolve(adminDir, gitdir.trim())),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
    );
    if (gitFile !== null && (yield* fs.exists(gitFile))) {
      const current = yield* worktreeAdminDir(path.dirname(gitFile));
      if ((yield* fs.realPath(current)) === (yield* fs.realPath(adminDir))) return "reused";
    }
    yield* fs.remove(adminDir, { recursive: true });
    return "removed";
  });
  const retryLeftovers = Effect.fn("StorageCleanup.retryLeftovers")(function* (
    entries: StorageCleanupReportEntry[],
  ) {
    const leftovers = yield* readLeftovers;
    const remaining: Array<(typeof leftovers)[number]> = [];
    for (const leftover of leftovers) {
      const { adminDir, entry } = leftover;
      if (entry.path === null) {
        remaining.push(leftover);
        continue;
      }
      const checkout = path.resolve(leftover.leasePath ?? entry.path);
      const commonDir = path.dirname(path.dirname(adminDir));
      const failure = yield* withWorkspaceLease(
        checkout,
        fs.realPath(commonDir).pipe(
          Effect.orElseSucceed(() => commonDir),
          Effect.flatMap((canonical) =>
            withGitWorktreeRegistrationLeases([canonical], removeLeftover(adminDir)),
          ),
        ),
      ).pipe(
        Effect.map((outcome) => {
          if (outcome === "locked") {
            remaining.push(leftover);
            entries.push({ ...entry, outcome: "kept", reason: "Worktree is locked" });
          } else if (outcome === "removed")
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
    trigger: StorageCleanupReport["trigger"],
    sharedThreadSnapshot?: CleanupThreadSnapshotReader,
    projectIds?: ReadonlySet<ProjectId>,
  ) {
    if (!anyWorktreePolicy(serverSettings, worktreeCleanupEnabled))
      return {
        waiting: false,
        waitingOnSession: false,
        waitingOnTerminal: false,
        kept: [],
        removedDeletedBranches: [],
        liveThreads: [],
        projects: [],
      };
    let waiting = false;
    let waitingOnSession = false;
    let waitingOnTerminal = false;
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
        Effect.flatMap((exists) => (exists ? fs.realPath(directory) : Effect.succeed(null))),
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
      // The Bot keeps persistent MEMORY.md and AGENTS.md here; never delete its workspace.
      if (scratchRoot !== null && pathKey(folder) === pathKey(path.join(scratchRoot, BOT_FOLDER)))
        return "bot workspace";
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
    const worktreePathReason = Effect.fn("StorageCleanup.worktreePathReason", {
      attributes: routineSpan,
    })(function* (worktreePath: string) {
      // Allow symlinked parents, never a symlinked worktree directory.
      const realPath = yield* fs.realPath(worktreePath);
      const realParent = yield* fs.realPath(path.dirname(worktreePath));
      if (realPath !== path.join(realParent, path.basename(worktreePath)))
        return "worktree is a symbolic link";
      if (!roots.some((root) => inside(root, realPath)))
        return "outside the managed worktree folder";
      const metadata = yield* fs.stat(path.join(worktreePath, ".git")).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
      );
      const linked = metadata !== null && (yield* isLinkedWorktree(worktreePath));
      if (!linked) return "worktree metadata is missing; files were retained";
      return null;
    });
    const worktreeLockReason = Effect.fn("StorageCleanup.worktreeLockReason")(function* (
      worktreePath: string,
    ) {
      const gitDirectory = (yield* git.execute({
        operation: "StorageCleanup.worktreeLock",
        cwd: worktreePath,
        args: ["rev-parse", "--absolute-git-dir"],
      })).stdout.trim();
      if (yield* fs.exists(path.join(gitDirectory, "locked"))) return "worktree is locked";
      return null;
    });
    // The project checkout passed the rule at `projectHead`; any other checkout's commits must
    // be on a remote or on its repository's own branch, or removing it loses them.
    const unshippedReason = Effect.fn("StorageCleanup.unshippedReason")(function* (
      taskFolder: TaskFolder,
      checkout: { readonly worktreePath: string; readonly repositoryPath: string },
      projectHead: string,
    ) {
      const checkoutHead = (yield* git.resolveCommit({
        cwd: checkout.worktreePath,
        revision: "HEAD",
      })).commitSha;
      if (checkout.worktreePath === taskFolder.projectPath)
        return checkoutHead === projectHead ? null : "commit changed since check";
      const pushed = yield* git.execute({
        operation: "StorageCleanup.checkoutPushed",
        cwd: checkout.worktreePath,
        args: [
          "for-each-ref",
          "--count=1",
          "--format=%(refname)",
          "--contains",
          checkoutHead,
          "refs/remotes",
        ],
      });
      if (pushed.stdout.trim() !== "") return null;
      const merged = yield* git.execute({
        operation: "StorageCleanup.checkoutMerged",
        cwd: checkout.repositoryPath,
        args: ["merge-base", "--is-ancestor", checkoutHead, "HEAD"],
        allowNonZeroExit: true,
      });
      return merged.exitCode === 0 ? null : "has commits that are not merged or pushed";
    });
    // The checks a single worktree passes before removal, for one checkout of a task folder.
    const inspectCheckout = Effect.fn("StorageCleanup.inspectCheckout")(
      function* (
        checkoutPath: string,
        phase: "teardown" | "remove",
        rules: WorktreeCleanupRules,
        settingsChanged: Effect.Effect<boolean, ServerSettingsError>,
        /** Under the merge and unchanged rules, why this checkout's commits would be lost. */
        unshippedReason: Effect.Effect<string | null, GitCommandError>,
        nestedCheckouts: ReadonlySet<string> = new Set(),
        mergedHead?: string,
      ) {
        const gitlinks: Gitlink[] = [];
        const reason =
          (yield* worktreePathReason(checkoutPath)) ??
          ((yield* branchChanged(checkoutPath, undefined, mergedHead))
            ? "repository or branch changed"
            : null) ??
          (yield* localChangesReason(checkoutPath, rules, nestedCheckouts, gitlinks)) ??
          (yield* unshippedReason);
        if (reason !== null) return { keep: reason, force: false, bytes: null };
        const { bytes, reason: measureReason } = yield* measureWorktreeBounded(
          checkoutPath,
          true,
          phase === "teardown" ? nestedCheckouts : undefined,
        );
        if (measureReason !== null) return { keep: measureReason, force: false, bytes };
        // Measuring takes time, and what follows deletes ignored files under these rules.
        if (yield* settingsChanged)
          return { keep: "settings changed since check", force: false, bytes };
        // Before anything is deleted: a submodule may be the reason this checkout stays whole.
        const submodules = yield* submoduleRemoval(
          checkoutPath,
          rules,
          gitlinks,
          phase === "teardown" ? nestedCheckouts : undefined,
        );
        if (submodules.reason !== null)
          return { keep: submodules.reason, force: submodules.force, bytes };
        const force =
          submodules.force || (yield* nestedGitlinksOnly(checkoutPath, nestedCheckouts));
        return {
          keep: force ? yield* localChangesReason(checkoutPath, rules, nestedCheckouts) : null,
          force,
          allowUntracked: rules.worktreeKeepWhen === "tracked-changes",
          bytes,
        };
      },
      Effect.catch((error) =>
        Effect.succeed({ keep: cleanupFailureReason(error), force: false, bytes: null }),
      ),
    );
    // Threads may store one checkout through different symlinked spellings; compare real paths.
    const canonicalPaths = new Map<string, string>();
    const canonical = Effect.fnUntraced(function* (target: string) {
      if (isWslSharePath(target)) return pathKey(target);
      const resolved = path.resolve(target);
      const cached = canonicalPaths.get(resolved);
      if (cached !== undefined) return cached;
      const realPath = yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
      const key = pathKey(realPath);
      canonicalPaths.set(resolved, key);
      return key;
    });
    const deletedRows = yield* sql<{ payload_json: string; workspaceRoot: string }>`
          SELECT t.payload_json, p.workspace_root AS "workspaceRoot"
          FROM orchestration_v2_projection_threads t
            INDEXED BY orchestration_v2_projection_threads_deleted_worktree_idx
          JOIN projection_projects p ON p.project_id = t.project_id
          WHERE t.deleted_at IS NOT NULL
            AND CASE WHEN json_valid(t.payload_json)
              THEN json_extract(t.payload_json, '$.worktreePath') END IS NOT NULL
        `.pipe(NodeSqliteClient.readOnly);
    // A deleted thread without a branch or managed workspace owns only a scratch folder.
    const deletedThreads = yield* Effect.filter(
      yield* Effect.forEach(deletedRows, (row) =>
        decodeCleanupThread(row.payload_json).pipe(
          Effect.map((thread) => ({ ...thread, workspaceRoot: row.workspaceRoot })),
        ),
      ),
      (thread) =>
        thread.worktreePath === null
          ? Effect.succeed(false)
          : thread.workspace !== undefined || thread.branch !== null
            ? Effect.succeed(true)
            : canonical(thread.worktreePath).pipe(
                Effect.map(
                  (key) =>
                    scratchRoot !== null && pathKey(path.dirname(key)) === pathKey(scratchRoot),
                ),
              ),
    );
    const removedDeletedBranches: Array<{
      readonly commonDir: string;
      readonly sourceCwd: string;
      readonly branch: string;
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
      readonly threadTitle: string;
    }> = [];
    const readCheckedOutBranch = (checkoutPath: string) =>
      git
        .execute({
          operation: "StorageCleanup.checkedOutBranch",
          cwd: checkoutPath,
          args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.map((result) => {
            const branch = result.exitCode === 0 ? result.stdout.trim() : "";
            return branch === "" ? null : branch;
          }),
          Effect.orElseSucceed(() => null),
        );
    const snapshot =
      sharedThreadSnapshot === undefined ? yield* readThreads() : yield* sharedThreadSnapshot;
    const threadsById = new Map(snapshot.threads.map((thread) => [thread.id, thread]));
    const defaultBranches = new Map<string, string | null>();
    const repoBaseAncestorChecks = new Map<string, number>();
    // Every worktree of a repository shares one primary remote; resolve it once per sweep.
    const primaryRemotes = new Map<string, string | null>();
    const primaryRemote = (repositoryCwd: string) =>
      Effect.suspend(() => {
        const cached = primaryRemotes.get(repositoryCwd);
        if (cached !== undefined) return Effect.succeed(cached);
        return Effect.gen(function* () {
          const remotes = yield* git.execute({
            operation: "StorageCleanup.listRemotes",
            cwd: repositoryCwd,
            args: ["remote"],
          });
          const remote =
            remotes.stdout.trim() === ""
              ? null
              : yield* git.resolvePrimaryRemoteName(repositoryCwd);
          primaryRemotes.set(repositoryCwd, remote);
          return remote;
        });
      });
    // Every worktree of a repository shares refs and config, so base commits and pull request
    // lookups resolve once per repository instead of once per worktree.
    type ResolvedCommit = Effect.Success<ReturnType<typeof git.resolveCommit>>;
    const commitsByRepositoryRef = new Map<string, ResolvedCommit>();
    const resolveRepositoryCommit = (repositoryCwd: string, revision: string) =>
      Effect.suspend(() => {
        const key = `${repositoryCwd}\0${revision}`;
        const cached = commitsByRepositoryRef.get(key);
        if (cached !== undefined) return Effect.succeed(cached);
        return Effect.tap(git.resolveCommit({ cwd: repositoryCwd, revision }), (commit) =>
          Effect.sync(() => commitsByRepositoryRef.set(key, commit)),
        );
      });
    type ResolvedBranchPullRequest = Effect.Success<
      ReturnType<typeof gitManager.branchPullRequest>
    >;
    const branchPullRequestsByRepositoryBranch = new Map<string, ResolvedBranchPullRequest>();
    const resolveBranchPullRequest = (repositoryCwd: string, branch: string) =>
      Effect.suspend(() => {
        const key = `${repositoryCwd}\0${branch}`;
        // Branch cleanup may spell the same repository through a symlink; the shared map is
        // keyed by the resolved path so both phases hit the same entry.
        const sharedKey = `${pathKey(repositoryCwd)}\0${branch}`;
        const cached = branchPullRequestsByRepositoryBranch.get(key);
        if (cached !== undefined) return Effect.succeed(cached);
        // Reuse a non-null lookup from branch cleanup earlier in this automatic sweep. A null
        // there may have missed a fork's pull request, so it is queried again with the wider
        // `includeHeadRepository` search.
        const shared = trigger === "automatic" ? sweepPullRequests.get(sharedKey) : undefined;
        if (shared != null) return Effect.succeed(shared);
        return Effect.tap(
          gitManager.branchPullRequest(
            { cwd: repositoryCwd, branch },
            {
              refresh: trigger === "manual",
              retryFailure: trigger === "manual",
              includeHeadRepository: true,
            },
          ),
          (pullRequest) =>
            Effect.sync(() => {
              branchPullRequestsByRepositoryBranch.set(key, pullRequest);
              if (trigger === "automatic" && pullRequest !== null)
                sweepPullRequests.set(sharedKey, pullRequest);
            }),
        );
      });
    const commitPullRequestsByRepositoryCommit = new Map<string, ResolvedBranchPullRequest>();
    const refreshedCommitPullRequestRepos = new Set<string>();
    const resolveCommitPullRequest = (repositoryCwd: string, commit: string) =>
      Effect.suspend(() => {
        const repoKey = pathKey(repositoryCwd);
        const key = `${repoKey}\0${commit}`;
        const cached = commitPullRequestsByRepositoryCommit.get(key);
        if (cached !== undefined) return Effect.succeed(cached);
        if (trigger !== "manual") {
          const crossSweepCached = unmergedCommitPrCache.get(key);
          if (
            crossSweepCached !== undefined &&
            crossSweepCached.checkedAt <= now &&
            now < crossSweepCached.expiresAt
          ) {
            commitPullRequestsByRepositoryCommit.set(key, crossSweepCached.pullRequest);
            return Effect.succeed(crossSweepCached.pullRequest);
          }
        }
        const refresh = trigger === "manual" && !refreshedCommitPullRequestRepos.has(repoKey);
        return Effect.tap(
          gitManager.commitPullRequest(
            { cwd: repositoryCwd, commit },
            refresh ? { refresh: true } : undefined,
          ),
          (pullRequest) =>
            Effect.sync(() => {
              commitPullRequestsByRepositoryCommit.set(key, pullRequest);
              if (refresh) refreshedCommitPullRequestRepos.add(repoKey);
              if (pullRequest === null || pullRequest.state !== "merged") {
                const ttlMs =
                  pullRequest === null
                    ? UNMERGED_BRANCH_PR_CACHE_TTL_MS
                    : RECENT_UNMERGED_BRANCH_PR_CACHE_TTL_MS;
                unmergedCommitPrCache.delete(key);
                if (unmergedCommitPrCache.size >= MAX_UNMERGED_BRANCH_PR_CACHE_ENTRIES) {
                  const oldest = unmergedCommitPrCache.keys().next().value;
                  if (oldest !== undefined) unmergedCommitPrCache.delete(oldest);
                }
                unmergedCommitPrCache.set(key, {
                  pullRequest,
                  checkedAt: now,
                  expiresAt: now + ttlMs,
                });
              } else {
                unmergedCommitPrCache.delete(key);
              }
            }),
        );
      });
    const integrationReason = Effect.fn("StorageCleanup.integrationReason")(function* (
      worktreePath: string,
      repositoryCwd: string,
      branchName: string | null,
      settings: WorktreeCleanupRules,
      unchangedApplies: boolean,
      notDueReason: string,
      settledOwner: Pick<OrchestrationV2ThreadShell, "id" | "lineage" | "projectId"> | undefined,
      detached = false,
    ) {
      const head = yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" });
      const remote = yield* primaryRemote(repositoryCwd);
      let branch: string | null | undefined;
      let defaultRef: string;
      if (remote === null) {
        if (!unchangedApplies)
          return {
            eligible: false,
            reason: settings.worktreeUnchanged
              ? notDueReason
              : "no remote is configured for merged-worktree cleanup",
          };
        const projectHead = yield* git.execute({
          operation: "StorageCleanup.resolveProjectBranch",
          cwd: repositoryCwd,
          args: ["symbolic-ref", "--quiet", "HEAD"],
          allowNonZeroExit: true,
        });
        if (projectHead.exitCode !== 0)
          return { eligible: false, reason: "project branch is unavailable" };
        defaultRef = trimAsciiWhitespace(projectHead.stdout);
        branch = defaultRef.slice("refs/heads/".length);
      } else {
        const key = `${repositoryCwd}\0${remote}`;
        branch = defaultBranches.get(key);
        if (branch === undefined) {
          branch = yield* git.resolveDefaultBranchName(repositoryCwd, remote);
          branch ??= sweepRemoteHeads.get(`${pathKey(repositoryCwd)}\0${remote}`) ?? null;
          if (branch === null) {
            const remoteCacheKey = `${pathKey(repositoryCwd)}\0${remote}`;
            const cached =
              trigger !== "manual" ? remoteDefaultBranchCache.get(remoteCacheKey) : undefined;
            if (cached !== undefined && cached.checkedAt <= now && now < cached.expiresAt) {
              branch = cached.branch;
            } else {
              branch = yield* git
                .execute({
                  operation: "StorageCleanup.resolveDefaultBranch",
                  cwd: repositoryCwd,
                  args: ["ls-remote", "--symref", "--", remote, "HEAD"],
                  timeoutMs: 20_000,
                })
                .pipe(
                  Effect.map(
                    (result) =>
                      /^ref: refs\/heads\/(.+)\tHEAD\r?$/m.exec(result.stdout)?.[1] ?? null,
                  ),
                  Effect.orElseSucceed(() => null),
                );
              if (branch !== null && branch.length > 0 && trigger !== "manual") {
                remoteDefaultBranchCache.delete(remoteCacheKey);
                if (remoteDefaultBranchCache.size >= MAX_REMOTE_DEFAULT_BRANCH_CACHE_ENTRIES) {
                  const oldest = remoteDefaultBranchCache.keys().next().value;
                  if (oldest !== undefined) remoteDefaultBranchCache.delete(oldest);
                }
                remoteDefaultBranchCache.set(remoteCacheKey, {
                  branch,
                  checkedAt: now,
                  expiresAt: now + REMOTE_DEFAULT_BRANCH_CACHE_TTL_MS,
                });
              }
            }
          }
          defaultBranches.set(key, branch);
        }
        if (branch === null) return { eligible: false, reason: "default branch is unavailable" };
        defaultRef = `refs/remotes/${remote}/${branch}`;
        const refreshKey = `${pathKey(repositoryCwd)}\0${defaultRef}`;
        let refresh = sweepRefreshedDefaultRefs.get(refreshKey);
        if (refresh === undefined) {
          refresh = yield* Effect.exit(
            git.fetchRemoteTrackingBranch({
              cwd: repositoryCwd,
              remoteName: remote,
              remoteBranch: branch,
            }),
          );
          if (Exit.isFailure(refresh)) {
            remoteDefaultBranchCache.delete(`${pathKey(repositoryCwd)}\0${remote}`);
          }
          sweepRefreshedDefaultRefs.set(refreshKey, refresh);
        }
        yield* refresh;
      }
      const base = yield* resolveRepositoryCommit(repositoryCwd, defaultRef);
      let isAncestor = head.commitSha === base.commitSha;
      if (!isAncestor) {
        const repoBaseKey = `${pathKey(repositoryCwd)}\0${base.commitSha}`;
        let mergedCommits = sweepMergedCommitsByBase.get(repoBaseKey);
        if (mergedCommits === undefined) {
          const checks = (repoBaseAncestorChecks.get(repoBaseKey) ?? 0) + 1;
          repoBaseAncestorChecks.set(repoBaseKey, checks);
          if (checks >= 2) {
            const mergedResult = yield* git
              .execute({
                operation: "StorageCleanup.mergedWorktreeCommits",
                cwd: repositoryCwd,
                args: [
                  "for-each-ref",
                  `--merged=${base.commitSha}`,
                  "--format=%(objectname)",
                  "refs/heads/",
                ],
                allowNonZeroExit: true,
                appendTruncationMarker: true,
              })
              .pipe(Effect.option);
            const commits = new Set<string>();
            if (
              Option.isSome(mergedResult) &&
              mergedResult.value.exitCode === 0 &&
              !mergedResult.value.stdoutTruncated
            ) {
              for (const line of mergedResult.value.stdout.split(/\r?\n/)) {
                const sha = line.trim();
                if (sha) commits.add(sha);
              }
            }
            sweepMergedCommitsByBase.set(repoBaseKey, commits);
            mergedCommits = commits;
          }
        }
        if (mergedCommits?.has(head.commitSha) === true) {
          isAncestor = true;
        } else {
          const ancestor = yield* git.execute({
            operation: "StorageCleanup.integratedBranch",
            cwd: worktreePath,
            args: ["merge-base", "--is-ancestor", head.commitSha, base.commitSha],
            allowNonZeroExit: true,
          });
          isAncestor = ancestor.exitCode === 0;
        }
      }
      // A rebase or cherry-pick land rewrites SHAs; patch-equivalent commits still count.
      // Merge commits have no patch id, so `--cherry-pick` never drops them.
      const integrated =
        isAncestor ||
        (yield* git
          .execute({
            operation: "StorageCleanup.integratedPatches",
            cwd: worktreePath,
            args: [
              "rev-list",
              "--cherry-pick",
              "--right-only",
              `${base.commitSha}...${head.commitSha}`,
            ],
            allowNonZeroExit: true,
            appendTruncationMarker: true,
          })
          .pipe(
            Effect.map(
              (result) =>
                result.exitCode === 0 &&
                !result.stdoutTruncated &&
                trimAsciiWhitespace(result.stdout) === "",
            ),
          ));
      if (integrated && unchangedApplies && !detached)
        return {
          eligible: true,
          reason:
            remote === null
              ? "no commits beyond the project branch"
              : "no commits beyond the default branch",
        };
      const finishedSubagent =
        settings.worktreeOnMerge &&
        remote !== null &&
        settledOwner?.lineage.relationshipToParent === "subagent";
      if (finishedSubagent && integrated && !detached)
        return { eligible: true, reason: "work is on the default branch" };
      if (
        (detached || (branchName === null && settings.worktreeOnMerge && !integrated)) &&
        remote !== null
      ) {
        // A review checkout sits on the pull request's head, under a branch name of its own.
        const pullRequest = yield* resolveCommitPullRequest(repositoryCwd, head.commitSha);
        if (
          storageCleanupPullRequestMerged(pullRequest, {
            branch: pullRequest?.headRef ?? "",
            defaultBranch: branch,
            headSha: head.commitSha,
            integrated: false,
          })
        )
          return { eligible: true, reason: "pull request was merged", headSha: head.commitSha };
      } else if (remote !== null && settings.worktreeOnMerge && branchName !== null) {
        const pullRequest = yield* resolveBranchPullRequest(repositoryCwd, branchName);
        const checkedOut =
          pullRequest?.state === "merged" &&
          pullRequest.headRef !== branchName &&
          (yield* gitManager.checkedOutPullRequest({
            cwd: worktreePath,
            branch: branchName,
            url: pullRequest.url,
          }));
        if (
          storageCleanupPullRequestMerged(pullRequest, {
            branch: branchName,
            defaultBranch: branch,
            headSha: head.commitSha,
            integrated,
            checkedOut,
          })
        )
          return { eligible: true, reason: "pull request was merged" };
      }
      if (finishedSubagent && !detached) {
        const seen = new Set<ThreadId>([settledOwner.id]);
        let child: Pick<OrchestrationV2ThreadShell, "lineage"> = settledOwner;
        while (
          child.lineage.relationshipToParent === "subagent" &&
          child.lineage.parentThreadId !== null
        ) {
          const parent = threadsById.get(child.lineage.parentThreadId);
          if (
            !parent ||
            seen.has(parent.id) ||
            parent.projectId !== settledOwner.projectId ||
            parent.lineage.rootThreadId !== settledOwner.lineage.rootThreadId
          )
            break;
          seen.add(parent.id);
          child = parent;
          if (parent.branch === null || parent.branch === branchName) continue;
          const pullRequest = yield* resolveBranchPullRequest(repositoryCwd, parent.branch);
          const headSha = pullRequest?.headSha;
          if (
            pullRequest?.state !== "merged" ||
            pullRequest.headRef !== parent.branch ||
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
          const shippedByPatch =
            shipped.exitCode === 0 ||
            (yield* git
              .execute({
                operation: "StorageCleanup.shippedThroughParentPatches",
                cwd: worktreePath,
                args: [
                  "rev-list",
                  "--cherry-pick",
                  "--right-only",
                  `${headSha}...${head.commitSha}`,
                ],
                allowNonZeroExit: true,
                appendTruncationMarker: true,
              })
              .pipe(
                Effect.map(
                  (result) =>
                    result.exitCode === 0 &&
                    !result.stdoutTruncated &&
                    trimAsciiWhitespace(result.stdout) === "",
                ),
              ));
          if (shippedByPatch) return { eligible: true, reason: "parent's pull request was merged" };
        }
      }
      return {
        eligible: false,
        reason:
          remote === null
            ? integrated
              ? notDueReason
              : "has commits beyond the project branch"
            : null,
      };
    });
    const handledWorkspaces = new Set<string>();
    type WorkspaceGroup = Effect.Success<ReturnType<typeof managedWorktrees.list>>[number];
    let workspaceByThread: Map<ThreadId, WorkspaceGroup> | undefined;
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
      for (const terminal of yield* terminals.listMetadata) {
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
    // Cheap per-thread checks that need no worktree inventory. Anything kept or skipped here
    // never reaches `managedWorktrees.list`, which inspects every checkout with git.
    const precheckWorkspaceThread = Effect.fnUntraced(function* (
      member: OrchestrationV2ThreadShell,
    ) {
      const workspace = member.workspace!;
      const present = yield* Effect.forEach(workspace.resources, (resource) =>
        fs.exists(resource.checkoutRoot).pipe(Effect.orElseSucceed(() => false)),
      );
      if (!present.some(Boolean)) return { kind: "missing" as const };
      if (workspace.resources.some((resource) => resource.ownership !== "managed"))
        return { kind: "keep" as const, reason: "Borrowed repositories cannot be removed." };
      const rules = resolveWorktreeCleanup(serverSettings, member.projectId);
      const settlementChain = worktreeSettlementChain(member, threadsById, now, serverSettings);
      if (
        pendingSettleScripts.has(member.id) ||
        settlementChain.some((ancestor) => pendingSettleScripts.has(ancestor.id))
      )
        return { kind: "keep" as const, reason: "settle script is queued" };
      const settlement = settlementChain.at(-1);
      const settledAt =
        settlement?.settledAt == null ? null : DateTime.toEpochMillis(settlement.settledAt);
      const activity = storageCleanupActivityAt(member);
      if (
        settledAt !== null &&
        now - Math.max(DateTime.toEpochMillis(member.updatedAt), activity) < SETTLE_SCRIPT_GRACE_MS
      )
        return { kind: "keep" as const, reason: "settled moments ago" };
      const old =
        rules.worktreeAfterDays !== null && activity < now - rules.worktreeAfterDays * DAY_MS;
      const settled =
        settledAt !== null &&
        rules.worktreeSettledAfterDays !== null &&
        now - Math.max(settledAt, activity) >= rules.worktreeSettledAfterDays * DAY_MS;
      const subagentSettled =
        rules.worktreeSubagentSettledAfterDays !== null
          ? subagentRootSettledAt(member, threadsById, now, serverSettings)
          : null;
      const subagentSettledDue =
        subagentSettled !== null &&
        now - Math.max(subagentSettled.settledAt, activity) >=
          rules.worktreeSubagentSettledAfterDays! * DAY_MS;
      if (
        !old &&
        !settled &&
        !subagentSettledDue &&
        !rules.worktreeOnMerge &&
        !(rules.worktreeUnchanged && (settlement !== undefined || member.archivedAt !== null))
      )
        return { kind: "keep" as const, reason: "no cleanup rule is due" };
      if (yield* hasTerminal(workspace.resources.map((resource) => resource.checkoutRoot))) {
        waitingOnTerminal = true;
        return { kind: "keep" as const, reason: "open terminal" };
      }
      return null;
    });
    // Only idle, eligible, managed, unoccupied groups need the expensive worktree inspection.
    const automaticCandidates: OrchestrationV2ThreadShell[] = [];
    const workspacePrechecks = new Map<
      ThreadId,
      { readonly kind: "missing" } | { readonly kind: "keep"; readonly reason: string }
    >();
    for (const member of snapshot.threads) {
      if (
        (projectIds && !projectIds.has(member.projectId)) ||
        member.workspace === undefined ||
        !threadIdle(member, now, serverSettings) ||
        !worktreeCleanupEnabled({
          ...resolveWorktreeCleanup(serverSettings, member.projectId),
          worktreeOnDelete: false,
        })
      )
        continue;
      const precheck = yield* precheckWorkspaceThread(member);
      if (precheck === null) automaticCandidates.push(member);
      else workspacePrechecks.set(member.id, precheck);
    }
    const liveThreads = snapshot.threads.filter((thread) => thread.worktreePath !== null);
    const liveKeys = yield* Effect.forEach(liveThreads, (thread) =>
      canonical(thread.worktreePath!),
    );
    const groups = Map.groupBy(liveThreads, (_thread, index) => liveKeys[index]!);
    const projectsById = new Map(snapshot.projects.map((project) => [project.id, project]));
    const nestedThreadCounts = new Map<string, number>();
    const unindexedKeys: string[] = [];
    for (const [key, members] of groups) {
      if (path.sep !== "/" || canonicalPaths.get(key) !== key) {
        unindexedKeys.push(...members.map(() => key));
        continue;
      }
      let child = key;
      for (let parent = path.dirname(child); parent !== child; parent = path.dirname(child)) {
        nestedThreadCounts.set(parent, (nestedThreadCounts.get(parent) ?? 0) + members.length);
        child = parent;
      }
    }
    const deletedKeys = yield* Effect.forEach(deletedThreads, (thread) =>
      canonical(thread.worktreePath!),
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
    for (const thread of candidates) {
      if (projectIds && !projectIds.has(thread.projectId)) continue;
      if (thread.workspace !== undefined) {
        const settings = resolveWorktreeCleanup(serverSettings, thread.projectId);
        if (!("workspaceRoot" in thread)) {
          if (!worktreeCleanupEnabled({ ...settings, worktreeOnDelete: false })) continue;
          // A busy thread cannot be cleaned, so defer the (expensive) group inventory while it
          // runs, but still report it when a checkout is on disk.
          if (!threadIdle(thread, now, serverSettings)) {
            const present = yield* Effect.forEach(thread.workspace.resources, (resource) =>
              fs.exists(resource.checkoutRoot).pipe(Effect.orElseSucceed(() => false)),
            ).pipe(Effect.map((flags) => flags.some(Boolean)));
            if (present)
              entries.push({
                kind: "worktree",
                outcome: "kept",
                reason: sentence("thread is running or has pending work"),
                path: thread.worktreePath!,
                projectPath: null,
                threadId: thread.id,
                threadTitle: thread.title,
                bytes: null,
                files: null,
              });
            continue;
          }
          const precheck = workspacePrechecks.get(thread.id);
          if (precheck?.kind === "missing") continue;
          if (precheck?.kind === "keep") {
            entries.push({
              kind: "worktree",
              outcome: "kept",
              reason: sentence(precheck.reason),
              path: thread.worktreePath!,
              projectPath: null,
              threadId: thread.id,
              threadTitle: thread.title,
              bytes: null,
              files: null,
            });
            continue;
          }
          if (workspaceByThread === undefined) {
            const inventory = yield* managedWorktrees.list({
              projectIds: [...new Set(automaticCandidates.map((member) => member.projectId))],
              threadIds: new Set(automaticCandidates.map((member) => member.id)),
              skipBlockedInspection: true,
              resolveKeepWhen: (projectId) =>
                resolveWorktreeCleanup(serverSettings, projectId).worktreeKeepWhen,
            });
            workspaceByThread = new Map();
            for (const group of inventory) {
              for (const member of group.threads) {
                if (!workspaceByThread.has(member.id)) workspaceByThread.set(member.id, group);
              }
            }
          }
          const workspaceGroup = workspaceByThread.get(thread.id);
          if (!workspaceGroup || handledWorkspaces.has(workspaceGroup.id)) continue;
          handledWorkspaces.add(workspaceGroup.id);
          if (workspaceGroup.resources.every((resource) => !resource.present)) continue;
          // `ManagedWorktrees.list` already evaluated local-file blockers against each group's
          // strictest `worktreeKeepWhen`, so any blocked or failed status here is final.
          const blocker = workspaceGroup.reason;
          if (
            (workspaceGroup.status === "blocked" || workspaceGroup.status === "failed") &&
            blocker !== null
          ) {
            if (blocker === "Close this group's terminals before cleanup or recovery.")
              waitingOnTerminal = true;
            else if (blocker === "A provider session is still using this worktree.")
              waitingOnSession = true;
            entries.push({
              kind: "worktree",
              outcome: "kept",
              reason: sentence(blocker),
              path: thread.worktreePath!,
              projectPath: null,
              threadId: thread.id,
              threadTitle: thread.title,
              bytes: null,
              files: null,
            });
            continue;
          }
          const result = yield* Effect.gen(function* () {
            const members = workspaceGroup.threads.map((member) => threadsById.get(member.id));
            if (members.some((member) => member === undefined))
              return "workspace membership changed";
            const cached = Effect.fnUntraced(function* <K, A, E, R>(
              cache: Map<K, A>,
              key: K,
              compute: () => Effect.Effect<A, E, R>,
            ) {
              const existing = cache.get(key);
              if (existing !== undefined) return existing;
              const value = yield* compute();
              cache.set(key, value);
              return value;
            });
            const allMembersSubagent =
              members.length > 0 &&
              members.every(
                (member) =>
                  member !== undefined && member.lineage.relationshipToParent === "subagent",
              );
            const policies = members.flatMap((member) =>
              member
                ? [resolveWorktreeCleanup(serverSettings, member.projectId).worktreeKeepWhen]
                : [],
            );
            const keepWhen = policies.includes("any-local-files")
              ? "any-local-files"
              : policies.includes("uncommitted-changes")
                ? "uncommitted-changes"
                : "tracked-changes";
            const memberChecks: Array<{
              readonly member: OrchestrationV2ThreadShell;
              readonly rules: WorktreeCleanupRules;
              readonly settlement: OrchestrationV2ThreadShell | undefined;
              readonly settlementChain: ReadonlyArray<OrchestrationV2ThreadShell>;
              readonly subagentSettled: ReturnType<typeof subagentRootSettledAt>;
              readonly old: boolean;
              readonly settled: boolean;
              readonly subagentSettledDue: boolean;
              readonly dueByAgeOrSettlement: boolean;
            }> = [];
            for (const member of members) {
              if (!member) continue;
              const rules = resolveWorktreeCleanup(serverSettings, member.projectId);
              if (!worktreeCleanupEnabled(rules)) return "no rules apply to a shared task";
              if (!threadIdle(member, now, serverSettings))
                return "thread is running or has pending work";
              const activity = storageCleanupActivityAt(member);
              const settlementChain = worktreeSettlementChain(
                member,
                threadsById,
                now,
                serverSettings,
              );
              const subagentSettled =
                allMembersSubagent && rules.worktreeSubagentSettledAfterDays !== null
                  ? subagentRootSettledAt(member, threadsById, now, serverSettings)
                  : null;
              // A queued settle script still needs its checkout. The idle checks above cover a
              // running thread but not one whose script waits for the server-wide slot.
              if (
                pendingSettleScripts.has(member.id) ||
                settlementChain.some((ancestor) => pendingSettleScripts.has(ancestor.id)) ||
                (subagentSettled?.chain.some((ancestor) => pendingSettleScripts.has(ancestor.id)) ??
                  false)
              )
                return "settle script is queued";
              const settlement = settlementChain.at(-1);
              const settledAt =
                settlement?.settledAt == null ? null : DateTime.toEpochMillis(settlement.settledAt);
              const latestSettleBoundary = Math.max(
                DateTime.toEpochMillis(member.updatedAt),
                activity,
                ...(subagentSettled?.chain
                  .slice(1)
                  .map((ancestor) => DateTime.toEpochMillis(ancestor.updatedAt)) ?? []),
              );
              if (
                (settledAt !== null || subagentSettled !== null) &&
                now - latestSettleBoundary < SETTLE_SCRIPT_GRACE_MS
              )
                return "settled moments ago";
              const old =
                rules.worktreeAfterDays !== null &&
                activity < now - rules.worktreeAfterDays * DAY_MS;
              const settled =
                settledAt !== null &&
                rules.worktreeSettledAfterDays !== null &&
                now - Math.max(settledAt, activity) >= rules.worktreeSettledAfterDays * DAY_MS;
              const subagentSettledDue =
                subagentSettled !== null &&
                now - Math.max(subagentSettled.settledAt, activity) >=
                  rules.worktreeSubagentSettledAfterDays! * DAY_MS;
              const dueByAgeOrSettlement = old || settled || subagentSettledDue;
              memberChecks.push({
                member,
                rules,
                settlement,
                settlementChain,
                subagentSettled,
                old,
                settled,
                subagentSettledDue,
                dueByAgeOrSettlement,
              });
            }
            const realCheckoutPaths = new Map<string, string>();
            const bindings = new Map<string, WorkspaceRootBinding>();
            for (const { member } of memberChecks) {
              if (!member.workspace) continue;
              for (const resource of member.workspace.resources) {
                const binding = member.workspace.bindings.find(
                  (binding) => binding.resourceId === resource.id,
                );
                if (!binding) continue;
                const checkout = yield* cached(realCheckoutPaths, resource.checkoutRoot, () =>
                  fs
                    .realPath(resource.checkoutRoot)
                    .pipe(Effect.orElseSucceed(() => path.resolve(resource.checkoutRoot))),
                );
                bindings.set(checkout, binding);
              }
            }
            for (const resource of workspaceGroup.resources) {
              if (!resource.present) return "some working directories are missing";
              if (!bindings.has(resource.path)) return "workspace branch or source is unavailable";
            }
            let reason = "";
            const observed = new Map<ThreadId, OrchestrationV2ThreadShell>();
            const settlementChains = new Map<ThreadId, ReadonlyArray<ThreadId>>();
            const subagentSettledChains = new Map<ThreadId, ReadonlyArray<ThreadId>>();
            const detachedChecks = new Map<string, string | undefined>();
            const pathReasonCache = new Map<
              string,
              Effect.Success<ReturnType<typeof worktreePathReason>>
            >();
            const branchChangedCache = new Map<
              string,
              Effect.Success<ReturnType<typeof branchChanged>>
            >();
            const localChangesCache = new Map<
              string,
              Effect.Success<ReturnType<typeof localChangesReason>>
            >();
            const integrationCache = new Map<
              string,
              Effect.Success<ReturnType<typeof integrationReason>>
            >();
            const checkIntegration = (input: {
              readonly resourcePath: string;
              readonly sourcePathAtBind: string;
              readonly branchName: string | null;
              readonly rules: WorktreeCleanupRules;
              readonly unchangedApplies: boolean;
              readonly detached: boolean;
              readonly settledOwner: OrchestrationV2ThreadShell | undefined;
            }) => {
              const key = JSON.stringify([
                input.resourcePath,
                input.sourcePathAtBind,
                input.branchName,
                input.rules.worktreeOnMerge,
                input.rules.worktreeUnchanged,
                input.unchangedApplies,
                input.detached,
                input.settledOwner?.lineage.relationshipToParent === "subagent"
                  ? input.settledOwner.id
                  : "",
              ]);
              return cached(integrationCache, key, () =>
                integrationReason(
                  input.resourcePath,
                  input.sourcePathAtBind,
                  input.branchName,
                  input.rules,
                  input.unchangedApplies,
                  "not settled",
                  input.settledOwner,
                  input.detached,
                ),
              );
            };
            for (const {
              member,
              rules,
              settlement,
              settlementChain,
              subagentSettled,
              old,
              settled,
              subagentSettledDue,
              dueByAgeOrSettlement,
            } of memberChecks) {
              for (const resource of workspaceGroup.resources) {
                const binding = bindings.get(resource.path)!;
                // A damaged checkout must be kept before git status turns it into a failure.
                const pathReason = yield* cached(pathReasonCache, resource.path, () =>
                  worktreePathReason(resource.path),
                );
                if (pathReason !== null) return pathReason;
                if (resource.branch === null) {
                  const changed = yield* cached(branchChangedCache, resource.path, () =>
                    branchChanged(resource.path, undefined),
                  );
                  const allowMergedDetached = changed === "detached" && rules.worktreeOnMerge;
                  if (changed !== false && !allowMergedDetached)
                    return "repository or branch changed";
                  let mergedHead: string | undefined;
                  if (allowMergedDetached || !dueByAgeOrSettlement) {
                    if (!allowMergedDetached && !rules.worktreeUnchanged && !rules.worktreeOnMerge)
                      return "no cleanup rule is due";
                    const integrated = yield* checkIntegration({
                      resourcePath: resource.path,
                      sourcePathAtBind: binding.sourcePathAtBind,
                      branchName: null,
                      rules,
                      unchangedApplies:
                        rules.worktreeUnchanged &&
                        (settlement !== undefined || member.archivedAt !== null),
                      detached: allowMergedDetached,
                      settledOwner: settlement === undefined ? undefined : member,
                    });
                    if (!integrated.eligible)
                      return (
                        integrated.reason ??
                        (allowMergedDetached
                          ? "repository or branch changed"
                          : "workspace repositories are not all merged or unchanged")
                      );
                    reason = integrated.reason!;
                    if ("headSha" in integrated) mergedHead = integrated.headSha;
                  }
                  detachedChecks.set(resource.path, mergedHead);
                } else if (!dueByAgeOrSettlement) {
                  if (!rules.worktreeUnchanged && !rules.worktreeOnMerge)
                    return "no cleanup rule is due";
                  const integrated = yield* checkIntegration({
                    resourcePath: resource.path,
                    sourcePathAtBind: binding.sourcePathAtBind,
                    branchName: resource.branch,
                    rules,
                    unchangedApplies:
                      rules.worktreeUnchanged &&
                      (settlement !== undefined || member.archivedAt !== null),
                    detached: false,
                    settledOwner: settlement === undefined ? undefined : member,
                  });
                  if (!integrated.eligible)
                    return (
                      integrated.reason ?? "workspace repositories are not all merged or unchanged"
                    );
                  reason = integrated.reason!;
                }
                const changes = yield* cached(
                  localChangesCache,
                  `${resource.path}\0${rules.worktreeKeepWhen}`,
                  () => localChangesReason(resource.path, rules),
                );
                if (changes !== null) return changes;
              }
              if (old) reason = "inactive retention expired";
              else if (settled) reason = "settled retention expired";
              else if (subagentSettledDue) reason = "subagent settled retention expired";
              observed.set(member.id, member);
              for (const ancestor of settlementChain) observed.set(ancestor.id, ancestor);
              settlementChains.set(
                member.id,
                settlementChain.map((ancestor) => ancestor.id),
              );
              if (subagentSettledDue && subagentSettled !== null) {
                for (const ancestor of subagentSettled.chain) observed.set(ancestor.id, ancestor);
                subagentSettledChains.set(
                  member.id,
                  subagentSettled.chain.map((ancestor) => ancestor.id),
                );
              }
            }
            const beforeRemove = Effect.gen(function* () {
              const currentSettings = yield* settingsService.getSettings;
              const latest = new Map<ThreadId, OrchestrationV2ThreadShell>();
              for (const previous of observed.values()) {
                const current = yield* projections.getThreadShell(previous.id);
                if (
                  !current ||
                  current.projectId !== previous.projectId ||
                  pendingSettleScripts.has(current.id) ||
                  !threadIdle(current, now, currentSettings) ||
                  storageCleanupActivityAt(current) !== storageCleanupActivityAt(previous) ||
                  !Equal.equals(current.settledAt, previous.settledAt) ||
                  (current.settledAt !== null &&
                    !Equal.equals(current.updatedAt, previous.updatedAt)) ||
                  !Equal.equals(current.workspace, previous.workspace) ||
                  !Equal.equals(
                    resolveWorktreeCleanup(currentSettings, current.projectId),
                    resolveWorktreeCleanup(serverSettings, previous.projectId),
                  )
                )
                  return yield* new ManagedWorktreeError({
                    detail: "Thread activity or cleanup settings changed since inspection.",
                  });
                latest.set(current.id, current);
              }
              for (const [memberId, previousChain] of settlementChains) {
                const currentChain = worktreeSettlementChain(
                  latest.get(memberId)!,
                  latest,
                  now,
                  currentSettings,
                );
                if (
                  !Equal.equals(
                    currentChain.map((ancestor) => ancestor.id),
                    previousChain,
                  )
                )
                  return yield* new ManagedWorktreeError({
                    detail: "Parent settlement changed since inspection.",
                  });
              }
              for (const [memberId, previousChain] of subagentSettledChains) {
                const currentSubagent = subagentRootSettledAt(
                  latest.get(memberId)!,
                  latest,
                  now,
                  currentSettings,
                );
                if (
                  currentSubagent === null ||
                  !Equal.equals(
                    currentSubagent.chain.map((ancestor) => ancestor.id),
                    previousChain,
                  )
                )
                  return yield* new ManagedWorktreeError({
                    detail: "Parent settlement changed since inspection.",
                  });
              }
              for (const [detachedPath, mergedHead] of detachedChecks) {
                // Multi-repo removal invokes beforeRemove per checkout after removing earlier ones.
                if (!(yield* fs.exists(detachedPath).pipe(Effect.orElseSucceed(() => true))))
                  continue;
                if ((yield* branchChanged(detachedPath, undefined, mergedHead)) !== false)
                  return yield* new ManagedWorktreeError({
                    detail: "Detached worktree state changed since inspection.",
                  });
              }
            }).pipe(
              Effect.mapError((cause) =>
                isManagedWorktreeError(cause)
                  ? cause
                  : new ManagedWorktreeError({
                      detail: "Could not recheck workspace activity.",
                      cause,
                    }),
              ),
            );
            if (yield* hasTerminal(workspaceGroup.resources.map((resource) => resource.path))) {
              waitingOnTerminal = true;
              return "open terminal";
            }
            const [removed] = yield* managedWorktrees.remove(
              {
                targets: [workspaceGroup],
                deleteIgnoredFiles: keepWhen !== "any-local-files",
              },
              { beforeRemove, releaseIdleSessions: true, keepWhen },
            );
            if (removed?.outcome !== "removed") {
              if (removed?.detail?.includes("terminals")) waitingOnTerminal = true;
              if (removed?.detail?.includes("provider session")) waitingOnSession = true;
              return removed?.detail ?? "workspace cleanup was skipped";
            }
            for (const resource of workspaceGroup.resources)
              entries.push({
                kind: "worktree",
                outcome: "removed",
                reason: sentence(reason),
                path: resource.path,
                projectPath: null,
                threadId: thread.id,
                threadTitle: thread.title,
                bytes: null,
                files: null,
              });
            return null;
          }).pipe(Effect.result);
          if (result._tag === "Failure" || result.success !== null)
            entries.push({
              kind: "worktree",
              outcome: result._tag === "Failure" ? "failed" : "kept",
              reason:
                result._tag === "Failure"
                  ? cleanupFailureReason(result.failure)
                  : sentence(result.success!),
              path: thread.worktreePath!,
              projectPath: null,
              threadId: thread.id,
              threadTitle: thread.title,
              bytes: null,
              files: null,
            });
          continue;
        }
        const entry: StorageCleanupReportEntry = {
          kind: "worktree",
          outcome: "kept",
          reason: "Workspace history retains this group until its task is deleted",
          path: thread.worktreePath!,
          projectPath: null,
          threadId: thread.id,
          threadTitle: thread.title,
          bytes: null,
          files: null,
        };
        if (!("workspaceRoot" in thread) || !settings.worktreeOnDelete) {
          entries.push(entry);
          continue;
        }
        const workspace = thread.workspace;
        if (workspace.resources.some((resource) => resource.ownership !== "managed")) {
          entries.push({ ...entry, reason: "Borrowed repositories cannot be removed." });
          continue;
        }
        // Every checkout already gone leaves nothing for the group removal to do.
        const presentFlags = yield* Effect.forEach(workspace.resources, (resource) =>
          fs.exists(resource.checkoutRoot).pipe(Effect.orElseSucceed(() => true)),
        );
        if (presentFlags.every((present) => !present)) continue;
        // Mirror the blockers `WorkspaceCleanup.remove` asserts so a retained directory reports
        // once instead of failing a removal attempt on every sweep.
        const unclean = yield* Effect.forEach(workspace.resources, (resource) =>
          Effect.gen(function* () {
            if (!(yield* fs.exists(resource.checkoutRoot).pipe(Effect.orElseSucceed(() => false))))
              return null;
            const real = yield* fs
              .realPath(resource.checkoutRoot)
              .pipe(Effect.orElseSucceed(() => resource.checkoutRoot));
            if (real !== resource.checkoutRoot) return `${resource.name} is a symbolic link.`;
            if (!(yield* fs.exists(path.join(resource.checkoutRoot, ".git"))))
              return `${resource.name} is no longer a linked worktree.`;
            if (yield* fs.exists(path.join(resource.identity.gitDir, "locked")))
              return `${resource.name} is locked.`;
            if (yield* hasSubmoduleFiles(resource.identity))
              return `${resource.name} has local submodule data.`;
            return null;
          }).pipe(Effect.orElseSucceed(() => null)),
        );
        const blocker = unclean.find((value): value is string => value !== null);
        if (blocker !== undefined) {
          entries.push({ ...entry, reason: blocker });
          continue;
        }
        const bindingsByResource = new Map(
          workspace.bindings.map((binding) => [binding.resourceId, binding]),
        );
        const observedWorkspaceBranches: Array<{
          readonly commonDir: string;
          readonly sourceCwd: string;
          readonly branch: string;
        }> = [];
        for (const resource of workspace.resources) {
          const binding = bindingsByResource.get(resource.id);
          const sourceCwd = binding?.sourcePathAtBind ?? thread.workspaceRoot;
          if (yield* fs.exists(resource.checkoutRoot).pipe(Effect.orElseSucceed(() => false))) {
            const checkedOut = yield* readCheckedOutBranch(resource.checkoutRoot);
            if (checkedOut !== null) {
              observedWorkspaceBranches.push({
                commonDir: resource.identity.commonDir,
                sourceCwd,
                branch: checkedOut,
              });
            }
          }
        }
        const result = yield* workspaceCleanup
          .remove({
            threadId: thread.id,
            workspace: thread.workspace,
            managedRoots: roots,
            beforeRemove: settingsService.getSettings.pipe(
              Effect.mapError(
                (cause) =>
                  new WorkspaceCleanup.WorkspaceCleanupError({
                    revisionId: thread.workspace!.id,
                    detail: "Cannot recheck workspace cleanup settings.",
                    cause,
                  }),
              ),
              Effect.flatMap((current) =>
                Equal.equals(resolveWorktreeCleanup(current, thread.projectId), settings)
                  ? Effect.void
                  : Effect.fail(
                      new WorkspaceCleanup.WorkspaceCleanupError({
                        revisionId: thread.workspace!.id,
                        detail: "Workspace cleanup settings changed since inspection.",
                      }),
                    ),
              ),
            ),
            isOccupied: Effect.fn("StorageCleanup.workspaceOccupied")(
              function* (cwd) {
                // Its settle script has not run yet, even though the thread reads as deleted.
                if (pendingSettleScripts.has(thread.id)) return true;
                if (yield* hasTerminal([path.resolve(cwd), yield* canonical(cwd)])) {
                  waitingOnTerminal = true;
                  return true;
                }
                const sessionRows = yield* sql<{
                  payload_json: string;
                }>`SELECT payload_json FROM orchestration_v2_projection_provider_sessions WHERE status != 'stopped'`;
                for (const row of sessionRows) {
                  const session = yield* decodeCleanupSession(row.payload_json);
                  if (
                    (session.cwd === cwd || inside(cwd, session.cwd)) &&
                    (yield* providerSessions.isLive(session.id))
                  ) {
                    if (!(yield* providerSessions.releaseIfIdle(session.id))) {
                      waitingOnSession = true;
                      waiting = true;
                      return true;
                    }
                  }
                }
                return false;
              },
              (effect) =>
                effect.pipe(
                  Effect.mapError(
                    (cause) =>
                      new WorkspaceCleanup.WorkspaceCleanupError({
                        revisionId: thread.workspace!.id,
                        detail: "Cannot inspect workspace occupancy.",
                        cause,
                      }),
                  ),
                ),
            ),
          })
          .pipe(Effect.result);
        if (result._tag === "Success") {
          for (const observed of observedWorkspaceBranches) {
            removedDeletedBranches.push({
              ...observed,
              projectId: thread.projectId,
              threadId: thread.id,
              threadTitle: thread.title,
            });
          }
        }
        entries.push(
          result._tag === "Success"
            ? {
                ...entry,
                outcome: "removed",
                reason: "Deleted task worktree group removed",
              }
            : { ...entry, reason: result.failure.message },
        );
        continue;
      }
      const settings = resolveWorktreeCleanup(serverSettings, thread.projectId);
      if (!worktreeCleanupEnabled(settings) || isWslSharePath(thread.worktreePath!)) continue;
      const worktreePath = path.resolve(thread.worktreePath!);
      const worktreeKey = yield* canonical(worktreePath);
      const worktreePaths = [worktreePath, worktreeKey];
      const group = groups.get(worktreeKey) ?? [];
      // No project threads have no branch; their folders sit directly in the scratch root.
      const scratch =
        thread.branch === null &&
        scratchRoot !== null &&
        pathKey(path.dirname(worktreeKey)) === pathKey(scratchRoot);
      const activityAt = Math.max(...group.map(storageCleanupActivityAt));
      const deleted = "workspaceRoot" in thread;
      const retention = deleted
        ? { ...settings, worktreeKeepWhen: "any-local-files" as const }
        : settings;
      const settlementChain = deleted
        ? []
        : worktreeSettlementChain(thread, threadsById, now, serverSettings);
      const settledThread = settlementChain.at(-1);
      const subagentSettledEntries =
        !deleted &&
        group.length > 0 &&
        group.every((member) => member.lineage.relationshipToParent === "subagent") &&
        settings.worktreeSubagentSettledAfterDays !== null
          ? group.map((member) => subagentRootSettledAt(member, threadsById, now, serverSettings))
          : null;
      const subagentSettled =
        subagentSettledEntries !== null && subagentSettledEntries.every((entry) => entry !== null)
          ? {
              chain: [
                ...new Map(
                  subagentSettledEntries
                    .flatMap((entry) => entry.chain)
                    .map((member) => [member.id, member]),
                ).values(),
              ],
              settledAt: Math.max(...subagentSettledEntries.map((entry) => entry.settledAt)),
            }
          : null;
      const members = deleted ? [thread, ...group] : group;
      const project = deleted
        ? { workspaceRoot: thread.workspaceRoot }
        : projectsById.get(thread.projectId);
      const entry: StorageCleanupReportEntry = {
        kind: "worktree",
        outcome: "kept",
        reason: "",
        path: worktreePath,
        projectPath: project?.workspaceRoot ?? null,
        threadId: thread.id,
        threadTitle: thread.title,
        bytes: null,
        files: null,
      };
      const keep = (reason: string) => {
        if (deleted && settings.worktreeOnDelete) kept.push(worktreePath);
        entries.push({ ...entry, reason: sentence(reason) });
      };
      // Reasons a provider session stop or finished deletion work can clear.
      const waitForStop = (reason: string) => {
        if (reason === "open terminal") waitingOnTerminal = true;
        if (reason === "provider session is still open") waitingOnSession = true;
        if (deleted && settings.worktreeOnDelete) waiting = true;
        return reason;
      };
      yield* Effect.gen(function* () {
        const taskFolder = yield* taskFolders.find(worktreePath);
        // Terminals, sessions and project folders anywhere in a task folder protect all of it.
        const guardedPath = taskFolder?.root ?? worktreePath;
        const guardedPaths =
          taskFolder === null ? worktreePaths : [guardedPath, yield* canonical(guardedPath)];
        const exists = yield* fs.exists(guardedPath).pipe(
          // A stored path under a regular file cannot exist, but access() fails with ENOTDIR.
          Effect.catchIf(
            (error) =>
              error.cause instanceof Error &&
              "code" in error.cause &&
              error.cause.code === "ENOTDIR",
            () => Effect.succeed(false),
          ),
        );
        // Threads bound to another checkout or a subdirectory inside the removed folder share it.
        const threadsElsewhereInFolder = (keys: ReadonlyArray<string>) =>
          Effect.filter(keys, (key) =>
            key === worktreeKey ? Effect.succeed(false) : occupies(guardedPaths, key),
          ).pipe(Effect.map((nested) => nested.length));
        if (!exists) return;
        if (
          !scratch &&
          thread.branch === null &&
          !roots.some((root) => inside(root, worktreePath)) &&
          !(yield* fs.exists(path.join(worktreePath, ".git")))
        )
          return;
        if (deleted && !settings.worktreeOnDelete) return keep("no rules apply");
        const elsewhere =
          guardedPaths[0] === worktreeKey && guardedPaths[1] === worktreeKey
            ? (nestedThreadCounts.get(worktreeKey) ?? 0) +
              (yield* threadsElsewhereInFolder(unindexedKeys))
            : yield* threadsElsewhereInFolder(liveKeys);
        if (elsewhere > 0 || (members.length > 1 && worktreeOwner(members) === undefined))
          return keep(`shared by ${members.length + elsewhere} threads`);
        if (project === undefined) return keep("project is unavailable");
        if (!group.every((member) => storageCleanupThreadIdle(member, now, serverSettings)))
          return keep(waitForStop("thread is running or has pending work"));
        if (thread.branch === null && !scratch) return keep("thread has no branch");
        if (group.some((member) => member.branch !== thread.branch))
          return keep("a subagent thread's branch differs from this worktree's branch");
        if (yield* hasTerminal(guardedPaths)) return keep(waitForStop("open terminal"));
        if (
          members.some((member) => pendingSettleScripts.has(member.id)) ||
          (subagentSettled?.chain.some((ancestor) => pendingSettleScripts.has(ancestor.id)) ??
            false)
        )
          return keep(waitForStop("settle script is queued"));
        if (
          [...group, ...settlementChain.slice(1), ...(subagentSettled?.chain.slice(1) ?? [])].some(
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
        const subagentSettledFor =
          subagentSettled === null ? null : now - Math.max(subagentSettled.settledAt, activityAt);
        const subagentSettledDays =
          subagentSettledFor === null ? null : Math.floor(subagentSettledFor / DAY_MS);
        const subagentSettledDue =
          subagentSettledFor !== null &&
          settings.worktreeSubagentSettledAfterDays !== null &&
          subagentSettledFor >= settings.worktreeSubagentSettledAfterDays * DAY_MS;
        // A worktree is unchanged before its first commit, so only finished threads qualify.
        const unchangedApplies =
          settings.worktreeUnchanged && (settledThread !== undefined || thread.archivedAt !== null);
        let eligible = deleted || old || settled || subagentSettledDue;
        let removalReason = deleted
          ? "thread was deleted"
          : old
            ? `inactive for ${formatDays(Math.floor((now - activityAt) / DAY_MS))}`
            : settled
              ? `settled for ${formatDays(settledDays)}`
              : `subagent settled for ${formatDays(subagentSettledDays)}`;
        const notDueReason =
          !deleted && settings.worktreeAfterDays !== null
            ? `inactive for ${Math.floor((now - activityAt) / DAY_MS)} of ${formatDays(settings.worktreeAfterDays)}`
            : settings.worktreeSettledAfterDays !== null
              ? settledFor === null
                ? "not settled"
                : `settled for ${settledDays} of ${formatDays(settings.worktreeSettledAfterDays)}`
              : settings.worktreeSubagentSettledAfterDays !== null &&
                  group.length > 0 &&
                  group.every((member) => member.lineage.relationshipToParent === "subagent")
                ? subagentSettledFor === null
                  ? "not settled"
                  : `subagent settled for ${subagentSettledDays} of ${formatDays(settings.worktreeSubagentSettledAfterDays)}`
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
            settings.worktreeAfterDays !== null ||
              settings.worktreeSettledAfterDays !== null ||
              settings.worktreeSubagentSettledAfterDays !== null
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
          const bindingKeys = yield* Effect.forEach(bindings, (binding) =>
            canonical(binding.worktreePath),
          );
          const latest = bindings.filter((_binding, index) => bindingKeys[index] === worktreeKey);
          const latestElsewhere = yield* threadsElsewhereInFolder(bindingKeys);
          if (latestElsewhere > 0) return `shared by ${members.length + latestElsewhere} threads`;
          if (yield* hasTerminal(guardedPaths)) return waitForStop("open terminal");
          if (latest.some((binding) => pendingSettleScripts.has(binding.threadId)))
            return waitForStop("settle script is queued");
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
          const latestKeys = yield* Effect.forEach(latestGroup, (shell) =>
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
                latestKeys[index] !== worktreeKey ||
                storageCleanupActivityAt(shell) !== storageCleanupActivityAt(previous)
              );
            })
          )
            return waitForStop("thread activity or shared worktree changed since check");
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
          if (subagentSettledDue && subagentSettled !== null) {
            const groupIds = new Set(latestGroup.map((shell) => shell.id));
            const ancestors = yield* Effect.forEach(
              subagentSettled.chain.filter((ancestor) => !groupIds.has(ancestor.id)),
              (ancestor) => projections.getThreadShell(ancestor.id),
            );
            const latestById = new Map(
              [...latestGroup, ...ancestors.filter((ancestor) => ancestor !== null)].map(
                (ancestor) => [ancestor.id, ancestor],
              ),
            );
            const latestEntries = latestGroup.map((member) =>
              subagentRootSettledAt(member, latestById, now, serverSettings),
            );
            const latestChainIds = latestEntries.every((entry) => entry !== null)
              ? [
                  ...new Set(
                    latestEntries.flatMap((entry) => entry.chain.map((ancestor) => ancestor.id)),
                  ),
                ]
              : null;
            const latestSettledAt =
              latestChainIds === null
                ? null
                : Math.max(...latestEntries.map((entry) => entry!.settledAt));
            if (
              latestChainIds === null ||
              latestSettledAt !== subagentSettled.settledAt ||
              !Equal.equals(
                latestChainIds,
                subagentSettled.chain.map((ancestor) => ancestor.id),
              )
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
              (yield* occupies(guardedPaths, session.cwd)) &&
              (yield* providerSessions.isLive(session.id))
            ) {
              if (!(yield* providerSessions.releaseIfIdle(session.id)))
                return waitForStop("provider session is still open");
            }
          }
          return null;
        });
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
        if (scratch) {
          const threadIds = members.map((member) => member.id);
          const blocked =
            (yield* scratchKeepReason(worktreePath, threadIds, retention)) ??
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
                (yield* scratchKeepReason(worktreePath, threadIds, retention)) ??
                (yield* blockedSinceCheck());
              if (blockedWhileMeasuring !== null) return keep(blockedWhileMeasuring);
              if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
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
        // `projectHead` is the project checkout's commit the merge or unchanged rule passed; null
        // when age, settling or deletion removes the folder whatever its commits. `mergedHead` is
        // set when that commit is on no branch and a merged pull request holds it.
        const removeTaskFolder = Effect.fnUntraced(function* (
          taskFolder: TaskFolder,
          projectHead: string | null,
          mergedHead?: string,
        ) {
          const blockedTaskFolder = yield* blockedSinceCheck();
          if (blockedTaskFolder !== null) return keep(blockedTaskFolder);
          return yield* withWorkspaceLease(
            worktreePath,
            Effect.gen(function* () {
              const blockedSinceLease = yield* blockedSinceCheck();
              if (blockedSinceLease !== null) return keep(blockedSinceLease);
              if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
              const checkoutBytes = new Map<string, number | null>();
              const adminDirs = new Map<string, string>();
              // Each checkout passes the checks a single worktree does, or it stays.
              const result = yield* taskFolders.remove({
                root: taskFolder.root,
                force: false,
                forget: deleted,
                projectCommands: TaskFolders.projectCommandsForLink(thread.linkOrigin),
                inspect: (checkout, phase) =>
                  worktreeAdminDir(checkout.worktreePath).pipe(
                    Effect.map((adminDir) => adminDirs.set(checkout.worktreePath, adminDir)),
                    Effect.ignore,
                    Effect.andThen(
                      inspectCheckout(
                        checkout.worktreePath,
                        phase,
                        retention,
                        settingsChangedSinceCheck,
                        projectHead === null
                          ? Effect.succeed(null)
                          : unshippedReason(taskFolder, checkout, projectHead),
                        // Removed before the checkout holding them, which then sees their gitlinks gone.
                        new Set(
                          taskFolder.repositories
                            .filter((nested) => inside(checkout.worktreePath, nested.worktreePath))
                            .map((nested) =>
                              path
                                .relative(checkout.worktreePath, nested.worktreePath)
                                .split(path.sep)
                                .join("/"),
                            ),
                        ),
                        checkout.worktreePath === taskFolder.projectPath ? mergedHead : undefined,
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
                  yield* noteLeftover(
                    adminDir,
                    { ...entry, path: keptCheckout.path },
                    worktreePath,
                  );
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
        });
        if (taskFolder !== null && eligible) return yield* removeTaskFolder(taskFolder, null);
        // The merge and unchanged rules read the thread's branch in the project checkout.
        if (taskFolder !== null && !taskFolder.projectIsWorktree) return keep(notDueReason);
        // Only the task folder's root was checked above; its checkout may already be gone.
        if (taskFolder !== null && !(yield* fs.exists(worktreePath))) return;
        const pathReason = yield* worktreePathReason(worktreePath);
        if (pathReason !== null) return keep(pathReason);
        if (yield* containsProjectRoot(worktreePaths, [project, ...snapshot.projects]))
          return keep("contains a project checkout");
        const checkBranchChange = !deleted || group.length > 0;
        const changed = checkBranchChange
          ? yield* branchChanged(worktreePath, thread.branch)
          : (false as const);
        // Only the merge rule can show that a detached commit on no branch survives removal.
        const detached = changed === "detached" && !eligible && settings.worktreeOnMerge;
        const keepChanged = Effect.gen(function* () {
          // A deleted owner cannot follow, so its remaining subagents stay on its branch.
          if (!deleted) yield* followBranch(worktreePath);
          return keep("repository or branch changed");
        });
        if (changed !== false && !detached) return yield* keepChanged;
        const keepNotDue = (reason: string) =>
          detached ? keepChanged : Effect.sync(() => keep(reason));
        const lockReason = yield* worktreeLockReason(worktreePath);
        if (lockReason !== null) return keep(lockReason);
        const head = yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" });
        if (!eligible) {
          const integration = yield* integrationReason(
            worktreePath,
            path.resolve(project.workspaceRoot),
            thread.branch,
            settings,
            unchangedApplies,
            notDueReason,
            settledThread === undefined ? undefined : thread,
            detached,
          );
          eligible = integration.eligible;
          if (integration.reason !== null) {
            if (!eligible) return yield* keepNotDue(integration.reason);
            removalReason = integration.reason;
          }
        }
        if (!eligible) return yield* keepNotDue(notDueReason);
        const mergedHead = detached ? head.commitSha : undefined;
        if (taskFolder !== null)
          return yield* removeTaskFolder(taskFolder, head.commitSha, mergedHead);
        const forceDeletedWorktree = deleted && !scratch;
        // A full status walks the whole checkout, so only a removable worktree pays for it.
        if (!forceDeletedWorktree) {
          const changes = yield* localChangesReason(worktreePath, retention);
          if (changes !== null) return keep(changes);
        }
        const blocked = yield* blockedSinceCheck();
        if (blocked !== null) return keep(blocked);
        // Inspect before the lease; provider startup must not wait for directory traversal.
        const inspection = yield* measureWorktree(worktreePath, true);
        if (inspection.reason !== null) return keep(inspection.reason);
        const bytes = inspection.bytes;
        yield* withWorkspaceLease(
          worktreePath,
          Effect.gen(function* () {
            const pathReason = yield* worktreePathReason(worktreePath);
            if (pathReason !== null) return keep(pathReason);
            const blockedWhileMeasuring = yield* blockedSinceCheck();
            if (blockedWhileMeasuring !== null) return keep(blockedWhileMeasuring);
            if (
              checkBranchChange &&
              (yield* branchChanged(worktreePath, thread.branch, mergedHead))
            )
              return keep("repository or branch changed since check");
            const lockReason = yield* worktreeLockReason(worktreePath);
            if (lockReason !== null) return keep(lockReason);
            if (
              !forceDeletedWorktree &&
              (yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" })).commitSha !==
                head.commitSha
            )
              return keep("commit changed since check");
            const gitlinks: Gitlink[] = [];
            if (!forceDeletedWorktree) {
              const finalChanges = yield* localChangesReason(
                worktreePath,
                retention,
                undefined,
                gitlinks,
              );
              if (finalChanges !== null) return keep(finalChanges);
            } else {
              const submoduleScan = yield* collectGitlinks(worktreePath, gitlinks).pipe(
                Effect.orElseSucceed(() => "submodules could not be inspected"),
              );
              if (submoduleScan !== null) return keep(submoduleScan);
            }
            if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
            const submodules = yield* submoduleRemoval(worktreePath, retention, gitlinks);
            if (submodules.reason !== null) return keep(submodules.reason);
            if (!forceDeletedWorktree && submodules.force) {
              const changes = yield* localChangesReason(worktreePath, retention);
              if (changes !== null) return keep(changes);
            }
            const repository = yield* worktreeRepository(worktreePath);
            const checkedOutBranch = forceDeletedWorktree
              ? yield* readCheckedOutBranch(worktreePath)
              : null;
            const adminDir = yield* worktreeAdminDir(worktreePath);
            yield* removeLinkedWorktree({
              stopWorktreeIndexRefresh: git.stopWorktreeIndexRefresh,
              operation: "StorageCleanup.cleanupGit",
              cwd: repository,
              worktreePath,
              // Git requires force for submodules and deleted-thread cleanup.
              force: forceDeletedWorktree || submodules.force,
              allowUntracked: retention.worktreeKeepWhen === "tracked-changes",
              execute: git.execute,
              run: cleanupGit,
            }).pipe(Effect.tapError(() => noteLeftover(adminDir, entry, worktreePath)));
            if (forceDeletedWorktree && checkedOutBranch !== null) {
              removedDeletedBranches.push({
                commonDir: repository,
                sourceCwd: project.workspaceRoot,
                branch: checkedOutBranch,
                projectId: thread.projectId,
                threadId: thread.id,
                threadTitle: thread.title,
              });
            }
            entries.push({ ...entry, outcome: "removed", reason: sentence(removalReason), bytes });
            yield* gitManager.invalidateStatus(project.workspaceRoot);
            // Preserve branch/path so ProviderTurnStartService can recreate the checkout on resume.
            yield* Effect.logInfo("storage cleanup removed worktree", { threadId: thread.id });
          }),
        );
      }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            entries.push({
              ...entry,
              outcome: "failed",
              reason: cleanupFailureReason(error),
            });
            if (deleted && settings.worktreeOnDelete) kept.push(worktreePath);
            yield* Effect.logWarning("storage cleanup failed for worktree", {
              threadId: thread.id,
              error,
            });
          }),
        ),
      );
    }
    if (!projectIds)
      yield* reportOrphanWorktrees(
        roots,
        (yield* projectStore.list({ includeDeleted: true })).flatMap((project) => [
          project.workspaceRoot,
          ...(project.workspaceConfig?.roots.map((root) => root.sourcePath) ?? []),
        ]),
        entries,
        scratchRoot,
        trigger,
      );
    return {
      waiting,
      waitingOnSession,
      waitingOnTerminal,
      kept,
      removedDeletedBranches,
      liveThreads: snapshot.threads,
      projects: snapshot.projects,
    };
  });

  // Deleted thread logs are never rotated, so only tombstones expire them; live rows always win.
  const deletedThreadLogs = Effect.fn("StorageCleanup.deletedThreadLogs")(function* (
    logsRoot: string,
  ) {
    const rows = yield* sql<{ threadId: string; deleted: number }>`
      SELECT thread_id AS "threadId", 0 AS deleted
      FROM orchestration_v2_projection_threads
        INDEXED BY orchestration_v2_projection_threads_project_settled_idx
      WHERE deleted_at IS NULL
      UNION ALL
      SELECT thread_id, 1
      FROM orchestration_v2_projection_threads
        INDEXED BY orchestration_v2_projection_threads_deleted_idx
      WHERE deleted_at IS NOT NULL
    `.pipe(NodeSqliteClient.readOnly);
    const live = rows.filter((row) => !row.deleted).map((row) => row.threadId);
    const deleted = rows.filter((row) => row.deleted).map((row) => row.threadId);
    const relative = (threadId: string) =>
      path.relative(logsRoot, providerThreadLogPath(config.providerEventLogPath, threadId));
    // Thread ids that normalize to the same file name keep it while any of them is live.
    const liveProviders = new Set(live.map(relative));
    const liveParts = new Set(live.flatMap(terminalHistoryThreadParts));
    const liveLegacy = new Set(
      live
        .filter(hasLegacyTerminalHistoryName)
        .map((threadId) => `${legacyTerminalThreadPart(threadId)}.log`),
    );
    return {
      providers: new Set(deleted.map(relative).filter((file) => !liveProviders.has(file))),
      terminalParts: [
        ...new Set(
          deleted.flatMap(terminalHistoryThreadParts).filter((part) => !liveParts.has(part)),
        ),
      ],
      terminalLegacy: new Set(
        deleted
          .filter(hasLegacyTerminalHistoryName)
          .map((threadId) => `${legacyTerminalThreadPart(threadId)}.log`)
          .filter((name) => !liveLegacy.has(name)),
      ),
      liveParts,
      liveLegacy,
    };
  });

  // Terminals the manager still tracks keep their history even when their thread is deleted.
  const liveTerminalLogNames = Effect.fn("StorageCleanup.liveTerminalLogNames")(function* () {
    const names = new Set<string>();
    for (const terminal of yield* terminals.listMetadata) {
      const [encodedPart, hashedPart] = terminalHistoryThreadParts(terminal.threadId);
      const isDefault = terminal.terminalId === DEFAULT_TERMINAL_ID;
      const encodedTerminal = isDefault ? null : Base64Url.encode(terminal.terminalId);
      const hashedTerminal = isDefault
        ? null
        : NodeCrypto.createHash("sha256").update(terminal.terminalId).digest("base64url");
      names.add(terminalHistoryFileName(encodedPart, encodedTerminal));
      names.add(terminalHistoryFileName(hashedPart, hashedTerminal));
      if (isDefault && hasLegacyTerminalHistoryName(terminal.threadId))
        names.add(`${legacyTerminalThreadPart(terminal.threadId)}.log`);
    }
    return names;
  });

  const cleanFiles = Effect.fn("StorageCleanup.cleanFiles")(function* (
    root: string,
    days: number | null,
    now: number,
    rotatedLogs: boolean,
    removed: { files: number; bytes: number },
  ) {
    if (days === null || !(yield* fs.exists(root))) return removed;
    const expired = rotatedLogs
      ? yield* deletedThreadLogs(root)
      : {
          providers: new Set<string>(),
          terminalParts: [] as string[],
          terminalLegacy: new Set<string>(),
          liveParts: new Set<string>(),
          liveLegacy: new Set<string>(),
        };
    // A symlinked parent (a linked T3 home) is fine; a symlinked folder is not.
    const realRoot = yield* fs.realPath(root);
    const realParent = yield* fs.realPath(path.dirname(root));
    if (realRoot !== path.join(realParent, path.basename(root))) return removed;
    const liveTerminalLogs = rotatedLogs ? yield* liveTerminalLogNames() : new Set<string>();
    const terminalRoot = path.join(
      realRoot,
      path.relative(path.resolve(root), path.resolve(config.terminalLogsDir)),
    );
    const terminalRootKey = pathKey(terminalRoot);
    const terminalRootInScope = inside(realRoot, terminalRoot);
    // Spread once: a per-file spread here would reallocate on every visited file.
    const livePartsList = [...expired.liveParts];
    const terminalPartSet = new Set(expired.terminalParts);
    // Base64Url includes `_`, so a deleted id can prefix-match a live thread's file name.
    const isLiveThreadLog = (name: string) =>
      expired.liveLegacy.has(name) ||
      (name.endsWith(".log") && expired.liveParts.has(name.slice(0, -4))) ||
      livePartsList.some((part) => name.startsWith(`${part}_`));
    const isDeletedTerminalLog = (name: string) =>
      expired.terminalLegacy.has(name) ||
      (name.endsWith(".log") && terminalPartSet.has(name.slice(0, -4))) ||
      expired.terminalParts.some((part) => name.startsWith(`${part}_`));
    const visit = Effect.fn("StorageCleanup.visitFiles")(function* (
      directory: string,
    ): Effect.fn.Return<void, PlatformError | ServerSettingsError> {
      for (const { name, type } of yield* fs
        .readDirectoryEntries(directory)
        .pipe(Effect.orElseSucceed(() => []))) {
        const target = path.join(directory, name);
        if (!inside(realRoot, target)) continue;
        const eligibleFile =
          !rotatedLogs ||
          /\.(?:log|ndjson)\.\d+$/.test(name) ||
          expired.providers.has(path.relative(realRoot, target)) ||
          (terminalRootInScope &&
            pathKey(directory) === terminalRootKey &&
            !liveTerminalLogs.has(name) &&
            !isLiveThreadLog(name) &&
            isDeletedTerminalLog(name));
        if (type === "SymbolicLink" || (type === "File" && !eligibleFile)) continue;
        const stat = yield* fs.lstat(target);
        if (stat.type === "SymbolicLink") continue;
        if ((yield* fs.realPath(target)) !== target) continue;
        if (stat.type === "Directory" && rotatedLogs) {
          yield* visit(target);
        } else if (stat.type === "File" && eligibleFile) {
          const modified = Option.getOrNull(stat.mtime);
          if (modified !== null && modified.getTime() < now - days * DAY_MS) {
            const current = (yield* settingsService.getSettings).storageCleanup;
            if ((rotatedLogs ? current.logsAfterDays : current.browserArtifactsAfterDays) !== days)
              return;
            yield* fs.remove(target);
            removed.files++;
            removed.bytes += reclaimableFileBytes(stat);
          }
        }
      }
    });
    yield* visit(realRoot);
    if (rotatedLogs) {
      // Keep provider event logs bounded even when no file is old enough to expire by age.
      const providerRoot = config.providerLogsDir;
      const providerStat = yield* fs
        .lstat(providerRoot)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
      const realProviderRoot =
        providerStat !== null && providerStat.type === "Directory"
          ? yield* fs
              .realPath(providerRoot)
              .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)))
          : null;
      if (realProviderRoot !== null && inside(realRoot, realProviderRoot)) {
        const base = path.basename(config.providerEventLogPath);
        const prefix = `${base.slice(0, base.length - path.extname(base).length)}.`;
        const names = new Set(yield* fs.readDirectory(realProviderRoot));
        const files: Array<{ path: string; bytes: number; mtime: number | null }> = [];
        for (const name of names) {
          if (!name.startsWith(prefix)) continue;
          const rest = name.slice(prefix.length);
          if (!rest.endsWith(".log") && !/\.log\.\d+$/.test(rest)) continue;
          // A `.rotating` sidecar marks an in-flight rotation; leave that file group alone.
          const baseLog = name.replace(/\.\d+$/, "");
          if (names.has(`${baseLog}.rotating`) || names.has(`${baseLog}.rotating.json`)) continue;
          const target = path.join(realProviderRoot, name);
          // EventNdjsonLogger may rotate or delete a file between listing and stat.
          const stat = yield* fs
            .lstat(target)
            .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
          if (stat === null || stat.type !== "File") continue;
          const realTarget = yield* fs
            .realPath(target)
            .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
          if (realTarget !== target) continue;
          const modified = Option.getOrNull(stat.mtime);
          files.push({
            path: target,
            bytes: Number(stat.size),
            // Unknown mtime must not sort as the epoch and become the first deletion.
            mtime: modified === null ? null : modified.getTime(),
          });
        }
        let totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
        if (totalBytes > PROVIDER_LOGS_MAX_TOTAL_BYTES) {
          files.sort(
            (left, right) =>
              (left.mtime ?? 0) - (right.mtime ?? 0) || left.path.localeCompare(right.path),
          );
          const recentCutoff = now - PROVIDER_LOGS_RECENT_GRACE_MS;
          for (const file of files) {
            if (totalBytes <= PROVIDER_LOGS_MAX_TOTAL_BYTES) break;
            if (file.mtime === null || file.mtime >= recentCutoff) continue;
            const current = (yield* settingsService.getSettings).storageCleanup;
            if (current.logsAfterDays !== days) return removed;
            const deleted = yield* fs.remove(file.path).pipe(
              Effect.as(true),
              Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
            );
            totalBytes -= file.bytes;
            if (!deleted) continue;
            removed.files++;
            removed.bytes += file.bytes;
          }
        }
      }
    }
    return removed;
  });

  const reportRef = yield* SubscriptionRef.make<StorageCleanupReport | null>(null);

  const cleanMergedBranches = Effect.fn("StorageCleanup.cleanMergedBranches")(function* (
    settings: ServerSettings,
    now: number,
    entries: StorageCleanupReportEntry[],
    trigger: StorageCleanupReport["trigger"],
    sharedThreadSnapshot: CleanupThreadSnapshotReader,
    projectIds?: ReadonlySet<ProjectId>,
  ) {
    if (
      !settings.autoDeleteMergedBranches &&
      !Object.values(settings.projectSettingsOverrides).some(
        (override) => override.autoDeleteMergedBranches === true,
      )
    )
      return { waitingOnSession: false, waitingOnTerminal: false };
    let waitingOnSession = false;
    let waitingOnTerminal = false;
    const projects = yield* projectStore.listShells();
    const readThreadsByBranch = yield* Effect.cachedWithTTL(
      sharedThreadSnapshot.pipe(
        Effect.map(({ threads }) => Map.groupBy(threads, (thread) => thread.branch)),
        Effect.withSpan("StorageCleanup.readMergedBranchThreads"),
      ),
      (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    );
    const managedRoots = yield* Effect.forEach(
      managedWorktreesDirectories(
        settings,
        config.worktreesDir,
        path,
        yield* HostProcess.HomeDirectory,
      ),
      (directory) =>
        fs.realPath(directory).pipe(Effect.orElseSucceed(() => path.resolve(directory))),
    );
    const enabled = (settings: ServerSettings, projectId: ProjectId) => {
      const effective = resolveProjectSettings(settings, projectId).settings;
      return effective.worktreeCleanup?.mode !== "off" && effective.autoDeleteMergedBranches;
    };
    type WorkspaceReference = {
      workspacePath: string | null;
      commonDir: string | null;
      branch: string | null;
    };
    type WorkspaceReferenceSnapshot = {
      readonly branchesByCommon: Map<string, Set<string>>;
      readonly uniqueWorkspaceRoots: ReadonlyArray<{ readonly workspaceRoot: string }>;
      readonly workspaceRealPathCache: Map<string, string>;
    };
    const projectRealPathCache = new Map<string, string>();
    // One sweep inspects many branches; this query is the same for all of them.
    let cachedWorkspaceReferences: WorkspaceReferenceSnapshot | undefined;
    const queryWorkspaceReferences = Effect.fn("StorageCleanup.workspaceReferences", {
      attributes: routineSpan,
    })(function* () {
      const references = yield* sql<WorkspaceReference>`
          SELECT json_extract(r.value, '$.checkoutRoot') AS "workspacePath",
            json_extract(r.value, '$.identity.commonDir') AS "commonDir",
            json_extract(b.value, '$.launchBranch') AS branch
          FROM orchestration_v2_projection_workspace_revisions w,
            json_each(w.payload_json, '$.resources') r
          LEFT JOIN json_each(w.payload_json, '$.bindings') b
            ON json_extract(b.value, '$.resourceId') = json_extract(r.value, '$.id')
          WHERE w.revision_id IN (
            SELECT json_extract(t.payload_json, '$.workspace.id')
            FROM orchestration_v2_projection_threads t
            WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
              AND json_valid(t.payload_json)
              AND json_extract(t.payload_json, '$.workspace.id') IS NOT NULL
          )
          UNION SELECT json_extract(r.value, '$.path'),
            json_extract(r.value, '$.source.identity.commonDir'),
            json_extract(r.value, '$.branch')
          FROM workspace_preparations w, json_each(w.payload_json, '$.resources') r
          WHERE EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads t
            WHERE t.thread_id = w.thread_id
              AND t.deleted_at IS NULL AND t.archived_at IS NULL
              AND (
                json_extract(r.value, '$.ready') IS NOT 1
                OR NOT json_valid(t.payload_json)
                OR json_extract(t.payload_json, '$.workspace') IS NULL
              )
          )
          UNION SELECT json_extract(r.value, '$.identity.checkoutRoot'),
            json_extract(r.value, '$.identity.commonDir'),
            json_extract(r.value, '$.branch')
          FROM managed_worktree_snapshots w, json_each(w.payload_json, '$.resources') r
          WHERE EXISTS (
            SELECT 1 FROM json_each(w.payload_json, '$.threads') s
            JOIN orchestration_v2_projection_threads t
              ON t.thread_id = json_extract(s.value, '$.id')
            WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
          )
          UNION SELECT json_extract(r.value, '$.sourcePath'), NULL, NULL
          FROM projection_projects p, json_each(p.workspace_config_json, '$.roots') r
          WHERE p.deleted_at IS NULL
        `.pipe(NodeSqliteClient.readOnly);
      const uniqueWorkspaceRoots = [
        ...new Set(
          references.flatMap((reference) =>
            typeof reference.workspacePath === "string" ? [reference.workspacePath] : [],
          ),
        ),
      ].map((workspaceRoot) => ({ workspaceRoot }));
      const branchesByCommon = new Map<string, Set<string>>();
      for (const { commonDir, branch } of references) {
        if (commonDir === null || branch === null) continue;
        const key = pathKey(commonDir);
        const names = branchesByCommon.get(key) ?? new Set<string>();
        names.add(branch);
        branchesByCommon.set(key, names);
      }
      const referenceSnapshot: WorkspaceReferenceSnapshot = {
        branchesByCommon,
        uniqueWorkspaceRoots,
        workspaceRealPathCache: new Map<string, string>(),
      };
      cachedWorkspaceReferences = referenceSnapshot;
      return referenceSnapshot;
    });
    const readCachedWorkspaceReferences = yield* Effect.cachedWithTTL(
      queryWorkspaceReferences(),
      (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    );
    const loadWorkspaceReferences = (fresh = false) =>
      Effect.suspend(() => {
        if (fresh) return queryWorkspaceReferences();
        if (cachedWorkspaceReferences !== undefined)
          return Effect.succeed(cachedWorkspaceReferences);
        return readCachedWorkspaceReferences;
      });
    const readBranches = Effect.fn("StorageCleanup.readLocalBranches")(function* (
      cwd: string,
      branch?: string,
    ) {
      const output = yield* git.execute({
        operation: "StorageCleanup.readLocalBranches",
        cwd,
        args: [
          "for-each-ref",
          "--format=%(refname:strip=2)%00%(objectname)%00%(worktreepath)%00",
          branch === undefined ? "refs/heads/" : `refs/heads/${branch}`,
        ],
      });
      if (output.stdoutTruncated)
        return yield* new GitCommandError({
          operation: "StorageCleanup.readLocalBranches",
          command: "git for-each-ref",
          cwd,
          detail: "Branch inspection exceeded the output limit.",
        });
      const fields = output.stdout.split("\0");
      const branches: Array<{ name: string; sha: string; worktreePath: string | null }> = [];
      for (let index = 0; index + 2 < fields.length; index += 3) {
        const name = fields[index]!.trim();
        if (!name) continue;
        branches.push({ name, sha: fields[index + 1]!, worktreePath: fields[index + 2] || null });
      }
      return branches;
    });
    const enabledProjects = projects.filter((project) => enabled(settings, project.id));
    // Preflight the directory before spawning Git: deleted project roots are common and must
    // not surface as spawn failures every sweep. Combine work-tree and common-dir probes into one
    // rev-parse call when untruncated.
    const inspectRepository = Effect.fn("StorageCleanup.inspectRepository")(function* (
      cwd: string,
    ) {
      const info = yield* fs
        .stat(cwd)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
      if (info === null || info.type !== "Directory") return null;
      const repository = yield* git.execute({
        operation: "StorageCleanup.inspectRepository",
        cwd,
        args: ["rev-parse", "--is-inside-work-tree", "--path-format=absolute", "--git-common-dir"],
        allowNonZeroExit: true,
      });
      const firstNewline = /\r?\n/.exec(repository.stdout);
      const insideWorkTree = (
        firstNewline === null ? repository.stdout : repository.stdout.slice(0, firstNewline.index)
      ).trim();
      if (insideWorkTree !== "true") return null;
      const inspectedCommon =
        firstNewline === null
          ? ""
          : repository.stdout
              .slice(firstNewline.index + firstNewline[0].length)
              .replace(/\r?\n$/, "");
      const common =
        repository.exitCode === 0 && !repository.stdoutTruncated && inspectedCommon.length > 0
          ? inspectedCommon
          : (yield* git.execute({
              operation: "StorageCleanup.repository",
              cwd,
              args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
            })).stdout.trim();
      return { common };
    });
    const probedProjects = yield* Effect.forEach(
      enabledProjects,
      (project) => {
        const cwd = project.workspaceRoot;
        const projectEntry = {
          kind: "branch" as const,
          outcome: "failed" as const,
          reason: "",
          path: null,
          projectPath: cwd,
          threadId: null,
          threadTitle: null,
          bytes: null,
          files: null,
        };
        return Effect.gen(function* () {
          const inspected = yield* inspectRepository(cwd);
          if (inspected === null) return { _tag: "skip" as const };
          return { _tag: "repo" as const, project, cwd, common: inspected.common, projectEntry };
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed({
              _tag: "error" as const,
              entry: { ...projectEntry, reason: cleanupFailureReason(error) },
            }),
          ),
        );
      },
      { concurrency: MERGED_BRANCH_PROJECT_CONCURRENCY },
    );
    const orderedSlots: Array<{ readonly entries: StorageCleanupReportEntry[] }> = [];
    const uniqueTargets: Array<{
      readonly project: (typeof enabledProjects)[number];
      readonly cwd: string;
      readonly cwds: string[];
      readonly owners: Set<ProjectId>;
      readonly common: string;
      readonly projectEntry: {
        readonly kind: "branch";
        readonly outcome: "failed";
        readonly reason: string;
        readonly path: null;
        readonly projectPath: string;
        readonly threadId: null;
        readonly threadTitle: null;
        readonly bytes: null;
        readonly files: null;
      };
      readonly repoEntries: StorageCleanupReportEntry[];
    }> = [];
    const targetsByCommon = new Map<string, (typeof uniqueTargets)[number]>();
    for (const probed of probedProjects) {
      if (probed._tag === "skip") continue;
      if (probed._tag === "error") {
        orderedSlots.push({ entries: [probed.entry] });
        continue;
      }
      const existing = targetsByCommon.get(probed.common);
      if (existing !== undefined) {
        existing.cwds.push(probed.cwd);
        existing.owners.add(probed.project.id);
        continue;
      }
      const repoEntries: StorageCleanupReportEntry[] = [];
      orderedSlots.push({ entries: repoEntries });
      const target = {
        ...probed,
        cwds: [probed.cwd],
        owners: new Set([probed.project.id]),
        repoEntries,
      };
      targetsByCommon.set(probed.common, target);
      uniqueTargets.push(target);
    }
    const targets = projectIds
      ? uniqueTargets.filter(({ owners }) => [...owners].some((id) => projectIds.has(id)))
      : uniqueTargets;
    let prLookups = 0;
    let prDeferred = 0;
    const repoOutcomes = yield* Effect.forEach(
      targets,
      ({ project, cwd, cwds, owners, common, projectEntry, repoEntries }) => {
        let repoWaitingOnSession = false;
        let repoWaitingOnTerminal = false;
        return Effect.gen(function* () {
          const branches = yield* readBranches(cwd);
          let candidates = branches.filter((branch) => !isMainOrMasterBranch(branch.name));
          if (trigger === "automatic") {
            const resume = nextPrBranch.get(common);
            const offset = resume ? candidates.findIndex((branch) => branch.name === resume) : -1;
            if (offset > 0)
              candidates = candidates.slice(offset).concat(candidates.slice(0, offset));
            nextPrBranch.delete(common);
          }
          if (candidates.length === 0) return;
          const remote = yield* git
            .resolvePrimaryRemoteName(cwd)
            .pipe(Effect.orElseSucceed(() => null));
          // Batch the repository's merged pull requests once so branches missing from the list
          // need no per-branch lookup. A truncated list cannot prove absence across sweeps.
          let mergedPrBranches: ReadonlySet<string> | null = null;
          let mergedPrListTruncated = false;
          let mergedPrListChecked = false;
          let automaticBranchPrLookups = 0;
          const loadMergedPrBranches = Effect.fnUntraced(function* () {
            if (mergedPrListChecked) return;
            mergedPrListChecked = true;
            if (typeof pullRequests.list !== "function") return;
            const commonKey = pathKey(common);
            if (trigger !== "manual") {
              const cached = mergedPrBranchesCache.get(commonKey);
              if (cached !== undefined && cached.checkedAt <= now && now < cached.expiresAt) {
                mergedPrBranches = cached.branches;
                mergedPrListTruncated = cached.truncated;
                return;
              }
            }
            const listed = yield* pullRequests
              .list(
                { state: "merged", projectId: project.id, limit: trigger === "manual" ? 500 : 99 },
                cwd,
              )
              .pipe(Effect.option);
            if (Option.isNone(listed)) return;
            const result = listed.value;
            if (
              result.errors.length > 0 ||
              !result.providers.some((provider) => provider.configured)
            )
              return;
            const branches = new Set(
              result.entries
                .filter(
                  (entry) => entry.state === "merged" && isMainOrMasterBranch(entry.baseBranch),
                )
                .map((entry) => entry.headBranch),
            );
            mergedPrBranches = branches;
            mergedPrListTruncated =
              result.truncated || Object.keys(result.nextCursors ?? {}).length > 0;
            if (trigger !== "manual") {
              // Re-insert to keep the entry newest, and evict the oldest when full.
              mergedPrBranchesCache.delete(commonKey);
              if (mergedPrBranchesCache.size >= MAX_MERGED_PR_BRANCHES_CACHE_ENTRIES) {
                const oldest = mergedPrBranchesCache.keys().next().value;
                if (oldest !== undefined) mergedPrBranchesCache.delete(oldest);
              }
              mergedPrBranchesCache.set(commonKey, {
                common,
                projectId: project.id,
                branches,
                truncated: mergedPrListTruncated,
                checkedAt: now,
                expiresAt: now + MERGED_PR_BRANCHES_CACHE_TTL_MS,
              });
            }
          });
          const baseSet = new Set<string>();
          for (const branch of branches) {
            if ((branch.name === "main" || branch.name === "master") && branch.sha) {
              baseSet.add(branch.sha);
            }
          }
          const mergedShasByBranch = new Map<string, Set<string>>();
          const fallbackBases: string[] = [];
          const inspectedBases = new Set<string>();
          const inspectMergedIntoBase = Effect.fnUntraced(function* (base: string) {
            if (inspectedBases.has(base)) return;
            inspectedBases.add(base);
            const mergedResult = yield* git
              .execute({
                operation: "StorageCleanup.mergedBranches",
                cwd,
                args: [
                  "for-each-ref",
                  `--merged=${base}`,
                  "--format=%(objectname)%00%(refname:strip=2)%00",
                  "refs/heads/",
                ],
                allowNonZeroExit: true,
              })
              .pipe(Effect.option);
            if (
              Option.isNone(mergedResult) ||
              mergedResult.value.exitCode !== 0 ||
              mergedResult.value.stdoutTruncated
            ) {
              fallbackBases.push(base);
              return;
            }
            // Pair each merged ref name with the exact commit SHA proven merged so a branch moved to
            // an unmerged commit before `readBranches` can never inherit an earlier merge proof.
            const mergedCommits = new Set<string>();
            const fields = mergedResult.value.stdout.split("\0");
            for (let index = 0; index + 1 < fields.length; index += 2) {
              const sha = fields[index]!.trim();
              const name = fields[index + 1]!.trim();
              if (!sha || !name) continue;
              mergedCommits.add(sha);
              const shas = mergedShasByBranch.get(name) ?? new Set<string>();
              shas.add(sha);
              mergedShasByBranch.set(name, shas);
            }
            for (const targetCwd of cwds) {
              sweepMergedCommitsByBase.set(`${pathKey(targetCwd)}\0${base}`, mergedCommits);
            }
          });
          for (const base of baseSet) {
            yield* inspectMergedIntoBase(base);
          }
          const projectRootCandidates = new Map<string, boolean>();
          const isProjectRootCandidate = Effect.fnUntraced(function* (
            branch: (typeof candidates)[number],
          ) {
            const cached = projectRootCandidates.get(branch.name);
            if (cached !== undefined) return cached;
            const result =
              branch.worktreePath !== null &&
              (yield* containsProjectRoot(
                yield* worktreePaths(branch.worktreePath),
                projects,
                projectRealPathCache,
              ));
            projectRootCandidates.set(branch.name, result);
            return result;
          });
          const baseRefs: string[] = [];
          if (remote !== null) {
            const remoteHeadsKey = `${pathKey(common)}\0${remote}`;
            const cachedEntry =
              trigger !== "manual" ? remoteMainHeadsCache.get(remoteHeadsKey) : undefined;
            const cachedHeads =
              cachedEntry !== undefined &&
              cachedEntry.checkedAt <= now &&
              now < cachedEntry.expiresAt
                ? cachedEntry
                : undefined;
            let preloadMergedPrBranches = false;
            if (cachedHeads === undefined && baseSet.size > 0) {
              for (const branch of candidates) {
                if (mergedShasByBranch.get(branch.name)?.has(branch.sha) === true) continue;
                if (yield* isProjectRootCandidate(branch)) continue;
                preloadMergedPrBranches = true;
                break;
              }
            }
            const refreshRemoteMainBases = Effect.gen(function* () {
              let defaultHead: string | undefined;
              let remoteHeads: ReadonlyMap<string, string | null>;
              if (cachedHeads !== undefined) {
                defaultHead = cachedHeads.defaultHead;
                remoteHeads = cachedHeads.remoteHeads;
              } else {
                const heads = yield* git.execute({
                  operation: "StorageCleanup.mainBranches",
                  cwd,
                  args: [
                    "ls-remote",
                    "--symref",
                    "--",
                    remote,
                    "HEAD",
                    "refs/heads/main",
                    "refs/heads/master",
                  ],
                  timeoutMs: 20_000,
                });
                if (heads.stdoutTruncated) return false;
                defaultHead = /^ref: refs\/heads\/(.+)\tHEAD\r?$/m.exec(heads.stdout)?.[1];
                const parsedHeads = new Map<string, string | null>();
                for (const line of heads.stdout.split(/\r?\n/)) {
                  for (const name of ["main", "master"] as const) {
                    const suffix = `\trefs/heads/${name}`;
                    if (!line.endsWith(suffix)) continue;
                    const sha = line.slice(0, -suffix.length).trim().toLowerCase();
                    parsedHeads.set(name, /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha) ? sha : null);
                  }
                }
                remoteHeads = parsedHeads;
                if (trigger !== "manual") {
                  remoteMainHeadsCache.delete(remoteHeadsKey);
                  if (remoteMainHeadsCache.size >= MAX_REMOTE_MAIN_HEADS_CACHE_ENTRIES) {
                    const oldest = remoteMainHeadsCache.keys().next().value;
                    if (oldest !== undefined) remoteMainHeadsCache.delete(oldest);
                  }
                  remoteMainHeadsCache.set(remoteHeadsKey, {
                    common,
                    projectId: project.id,
                    defaultHead,
                    remoteHeads,
                    checkedAt: now,
                    expiresAt: now + REMOTE_MAIN_HEADS_CACHE_TTL_MS,
                  });
                }
              }
              if (defaultHead) sweepRemoteHeads.set(`${pathKey(cwd)}\0${remote}`, defaultHead);
              const recordRefreshedDefaultRef = (
                trackingRef: string,
                refresh: Exit.Exit<void, GitCommandError>,
              ) => {
                for (const targetCwd of cwds) {
                  sweepRefreshedDefaultRefs.set(`${pathKey(targetCwd)}\0${trackingRef}`, refresh);
                }
              };
              for (const name of ["main", "master"] as const) {
                const remoteSha = remoteHeads.get(name);
                if (remoteSha === undefined) continue;
                const trackingRef = `refs/remotes/${remote}/${name}`;
                const local =
                  remoteSha === null
                    ? Option.none()
                    : yield* git.resolveCommit({ cwd, revision: trackingRef }).pipe(Effect.option);
                if (Option.isSome(local) && local.value.commitSha.toLowerCase() === remoteSha) {
                  recordRefreshedDefaultRef(trackingRef, Exit.void);
                  baseSet.add(local.value.commitSha);
                  continue;
                }
                const refreshExit = yield* Effect.exit(
                  git.fetchRemoteTrackingBranch({ cwd, remoteName: remote, remoteBranch: name }),
                );
                recordRefreshedDefaultRef(trackingRef, refreshExit);
                yield* refreshExit;
                baseRefs.push(trackingRef);
              }
              return true;
            });
            // Overlap remote Git head discovery with the repository's merged-PR listing when
            // unmerged candidates exist, avoiding back-to-back multi-second network waits.
            const [remoteHeadsReady] = yield* Effect.all(
              [
                refreshRemoteMainBases,
                preloadMergedPrBranches ? loadMergedPrBranches() : Effect.void,
              ],
              { concurrency: "unbounded" },
            );
            if (!remoteHeadsReady) return;
          }
          for (const revision of baseRefs) {
            const resolved = yield* git.resolveCommit({ cwd, revision }).pipe(Effect.option);
            if (Option.isSome(resolved)) baseSet.add(resolved.value.commitSha);
          }
          const bases = [...baseSet];
          if (bases.length === 0) return;
          for (const base of bases) {
            yield* inspectMergedIntoBase(base);
          }
          let changed = false;
          for (const branch of candidates) {
            const entry: StorageCleanupReportEntry = {
              ...projectEntry,
              outcome: "kept",
              path: branch.name,
            };
            const keep = (reason: string) =>
              repoEntries.push({ ...entry, reason: sentence(reason) });
            yield* Effect.gen(function* () {
              if (yield* isProjectRootCandidate(branch)) return keep("contains a project checkout");
              let merged = mergedShasByBranch.get(branch.name)?.has(branch.sha) === true;
              if (!merged) {
                for (const base of fallbackBases) {
                  const ancestor = yield* git.execute({
                    operation: "StorageCleanup.mergedBranch",
                    cwd,
                    args: ["merge-base", "--is-ancestor", branch.sha, base],
                    allowNonZeroExit: true,
                  });
                  if (ancestor.exitCode === 0) {
                    merged = true;
                    break;
                  }
                  if (ancestor.exitCode !== 1) return keep("merge inspection failed");
                }
              }
              if (!merged && remote !== null) {
                // A repo without remotes has no pull requests; skip the lookup entirely.
                const mergedMatches = (pr: GitManager.GitBranchPullRequest | null) =>
                  pr?.state === "merged" &&
                  isMainOrMasterBranch(pr.baseRef) &&
                  pr.headRef === branch.name &&
                  pr.headSha === branch.sha;
                yield* loadMergedPrBranches();
                const branchKey = `${common}\0${branch.name}\0${branch.sha}`;
                const seenInMergedPrList = mergedPrBranches?.has(branch.name) === true;
                const absentFromTruncatedMergedList =
                  mergedPrBranches !== null && mergedPrListTruncated && !seenInMergedPrList;
                let queryBranch = true;
                if (mergedPrBranches !== null && !seenInMergedPrList && !mergedPrListTruncated) {
                  queryBranch = false;
                } else if (trigger !== "manual") {
                  const cached = unmergedBranchPrCache.get(branchKey);
                  if (
                    cached !== undefined &&
                    cached.checkedAt <= now &&
                    now < cached.expiresAt &&
                    (!seenInMergedPrList || cached.seenInMergedPrList)
                  ) {
                    queryBranch = false;
                  }
                }
                if (queryBranch) {
                  if (trigger === "manual") {
                    merged = mergedMatches(
                      yield* gitManager.branchPullRequest(
                        { cwd, branch: branch.name },
                        { freshGitState: true },
                      ),
                    );
                  } else {
                    const sharedKey = `${pathKey(cwd)}\0${branch.name}`;
                    let pr = sweepPullRequests.get(sharedKey) ?? null;
                    if (pr === null) {
                      if (
                        automaticBranchPrLookups >= MAX_AUTOMATIC_BRANCH_PR_LOOKUPS_PER_REPOSITORY
                      ) {
                        prDeferred++;
                        if (!nextPrBranch.has(common)) {
                          if (nextPrBranch.size >= MAX_MERGED_PR_BRANCHES_CACHE_ENTRIES)
                            nextPrBranch.delete(nextPrBranch.keys().next().value!);
                          nextPrBranch.set(common, branch.name);
                        }
                        return keep("remote merge verification budget exhausted");
                      }
                      automaticBranchPrLookups++;
                      prLookups++;
                      pr = yield* gitManager.branchPullRequest(
                        { cwd, branch: branch.name },
                        { confirmTerminal: false },
                      );
                      // Worktree cleanup reuses this map without confirming the terminal state,
                      // so only an unmerged answer is safe to share.
                      if (pr !== null && pr.state !== "merged")
                        sweepPullRequests.set(sharedKey, pr);
                    }
                    // Only a merged answer needs a fresh git confirmation before deletion.
                    if (mergedMatches(pr)) {
                      const confirmed = yield* gitManager.branchPullRequest(
                        { cwd, branch: branch.name },
                        { freshGitState: true },
                      );
                      if (confirmed !== null) sweepPullRequests.set(sharedKey, confirmed);
                      merged = mergedMatches(confirmed);
                    }
                  }
                  if (!merged) {
                    const ttlMs = absentFromTruncatedMergedList
                      ? UNMERGED_BRANCH_PR_CACHE_TTL_MS
                      : RECENT_UNMERGED_BRANCH_PR_CACHE_TTL_MS;
                    // Re-insert to keep the entry newest, and evict the oldest when full.
                    unmergedBranchPrCache.delete(branchKey);
                    if (unmergedBranchPrCache.size >= MAX_UNMERGED_BRANCH_PR_CACHE_ENTRIES) {
                      const oldest = unmergedBranchPrCache.keys().next().value;
                      if (oldest !== undefined) unmergedBranchPrCache.delete(oldest);
                    }
                    unmergedBranchPrCache.set(branchKey, {
                      common,
                      projectId: project.id,
                      branch: branch.name,
                      checkedAt: now,
                      expiresAt: now + ttlMs,
                      seenInMergedPrList,
                    });
                  }
                }
              }
              if (!merged) return keep("not merged into main or master");
              const protection = Effect.fn("StorageCleanup.mergedBranchProtection", {
                attributes: routineSpan,
              })(function* () {
                const currentSettings = yield* settingsService.getSettings;
                if (!enabled(currentSettings, project.id)) return "automatic cleanup is disabled";
                const worktreePath = branch.worktreePath;
                const commonKey = pathKey(common);
                const resolvedWorktreePaths =
                  worktreePath === null ? null : yield* worktreePaths(worktreePath);
                // A workspace elsewhere in the multi-repository group keeps its branch and checkout
                // even when the recorded paths differ, so resolve both sides through symlinks and
                // nested roots. The same check also runs on a fresh read right before deletion.
                const workspaceReferenceProtection = Effect.fn(
                  "StorageCleanup.workspaceReferenceProtection",
                  { attributes: routineSpan },
                )(function* (referenceSnapshot: WorkspaceReferenceSnapshot) {
                  if (referenceSnapshot.branchesByCommon.get(commonKey)?.has(branch.name))
                    return "branch is retained by a multi-repository workspace";
                  if (
                    resolvedWorktreePaths !== null &&
                    (yield* containsProjectRoot(
                      resolvedWorktreePaths,
                      referenceSnapshot.uniqueWorkspaceRoots,
                      referenceSnapshot.workspaceRealPathCache,
                    ))
                  )
                    return "worktree belongs to a multi-repository workspace";
                  return null;
                });
                // A cached read covers most protected branches without touching SQL again.
                const cachedReferences = yield* loadWorkspaceReferences();
                const cachedRetention = yield* workspaceReferenceProtection(cachedReferences);
                if (cachedRetention !== null) return cachedRetention;
                // Only unarchived, undeleted threads keep a branch or worktree in use.
                const threads = (yield* readThreadsByBranch).get(branch.name) ?? [];
                const ids = new Set<ThreadId>();
                for (const thread of threads) {
                  if (owners.has(thread.projectId)) ids.add(thread.id);
                }
                if (worktreePath !== null) {
                  const key = pathKey(worktreePath);
                  const paths = yield* projections.getThreadWorktreePaths({
                    includeArchived: true,
                  });
                  for (const binding of paths) {
                    if (pathKey(binding.worktreePath) === key) ids.add(binding.threadId);
                  }
                }
                const related = (yield* Effect.forEach(ids, (id) =>
                  projections.getThreadShell(id),
                )).filter((thread) => thread !== null);
                const activeRelated = related.filter(
                  (thread) => thread.archivedAt === null && thread.deletedAt === null,
                );
                const sharing = activeRelated.filter(
                  (thread) =>
                    worktreePath !== null &&
                    thread.worktreePath !== null &&
                    pathKey(thread.worktreePath) === pathKey(worktreePath),
                );
                const worktreeExists =
                  worktreePath === null
                    ? false
                    : yield* fs.exists(worktreePath).pipe(Effect.orElseSucceed(() => true));
                if (worktreePath !== null && resolvedWorktreePaths !== null) {
                  if (
                    yield* containsProjectRoot(
                      resolvedWorktreePaths,
                      yield* projectStore.listShells(),
                      projectRealPathCache,
                    )
                  )
                    return "contains a project checkout";
                  if (yield* hasTerminal(worktreePath)) return "open terminal";
                  if (!worktreeExists) {
                    // A checkout already gone leaves only its branch. A live thread keeps it so the
                    // next turn can recreate the worktree; otherwise the branch is unused.
                    if (activeRelated.length > 0) return "worktree path is missing";
                  } else {
                    const real = yield* fs.realPath(worktreePath);
                    if (
                      !managedRoots.some(
                        (root) => !isFilesystemRoot(root, path) && inside(root, real),
                      )
                    )
                      return "outside the managed worktree folder";
                    const parent = yield* fs.realPath(path.dirname(worktreePath));
                    if (real !== path.join(parent, path.basename(worktreePath)))
                      return "worktree is a symbolic link";
                    if (
                      (yield* fs.stat(path.join(worktreePath, ".git")).pipe(
                        Effect.catchIf(
                          (error) => error.reason._tag === "NotFound",
                          () => Effect.succeed(null),
                        ),
                      ))?.type !== "File"
                    )
                      return "worktree metadata is missing; files were retained";
                    const gitDirectory = (yield* git.execute({
                      operation: "StorageCleanup.worktreeLock",
                      cwd: worktreePath,
                      args: ["rev-parse", "--absolute-git-dir"],
                    })).stdout.trim();
                    if (yield* fs.exists(path.join(gitDirectory, "locked")))
                      return "worktree is locked";
                    if (yield* branchChanged(worktreePath, branch.name))
                      return "repository or branch changed";
                    const changes = yield* localChangesReason(worktreePath, {
                      ...resolveWorktreeCleanup(currentSettings, project.id),
                      worktreeKeepWhen: "uncommitted-changes",
                    });
                    if (changes !== null) return changes;
                  }
                }
                if (worktreePath !== null && worktreeExists && sharing.length === 0) {
                  const modified = Option.getOrNull((yield* fs.stat(worktreePath)).mtime);
                  if (modified === null || modified.getTime() > now - ORPHAN_WORKTREE_GRACE_MS)
                    return "worktree was created recently";
                }
                if (sharing.length > 1 && worktreeOwner(sharing) === undefined)
                  return "worktree is shared by independent threads";
                for (const thread of activeRelated) {
                  if (!enabled(currentSettings, thread.projectId))
                    return "cleanup is disabled for a related thread's project";
                  if (!threadIdle(thread, now, currentSettings))
                    return "thread is running or has pending work";
                  if (now - storageCleanupActivityAt(thread) < SETTLE_SCRIPT_GRACE_MS)
                    return "thread was active moments ago";
                }
                if (worktreePath !== null) {
                  const rows = yield* sql<{ payload_json: string }>`
                  SELECT payload_json FROM orchestration_v2_projection_provider_sessions WHERE status != 'stopped'
                `.pipe(NodeSqliteClient.readOnly);
                  for (const row of rows) {
                    const session = yield* decodeCleanupSession(row.payload_json);
                    if (
                      (pathKey(session.cwd) === pathKey(worktreePath) ||
                        inside(worktreePath, session.cwd)) &&
                      (yield* providerSessions.isLive(session.id))
                    )
                      return "provider session is still open";
                  }
                }
                const latest = (yield* readBranches(cwd, branch.name)).find(
                  (candidate) => candidate.name === branch.name,
                );
                if (
                  latest?.sha !== branch.sha ||
                  (worktreeExists && latest.worktreePath !== worktreePath)
                )
                  return "branch or checkout changed since check";
                // A branch created for a worktree that never got a commit of its own is not merged
                // work; a live thread keeps it so the branch can back a recreated checkout. Only
                // worktrees created after this marker existed qualify; legacy ones wait for the
                // branch to be recreated or the thread to archive.
                const startSha = yield* git.readConfigValue(
                  cwd,
                  worktreeStartShaConfigKey(branch.name),
                );
                if (startSha !== null && startSha === branch.sha && activeRelated.length > 0)
                  return "branch has no commits of its own";
                // Right before deletion, re-read references so a workspace created during this
                // inspection still keeps its branch. This also refreshes the cache for later branches.
                const freshReferences = yield* loadWorkspaceReferences(true);
                return yield* workspaceReferenceProtection(freshReferences);
              });
              const remove = Effect.gen(function* () {
                const blocked = yield* protection();
                if (blocked !== null) {
                  if (blocked === "open terminal") {
                    repoWaitingOnTerminal = true;
                  } else if (
                    blocked === "provider session is still open" ||
                    blocked === "thread is running or has pending work" ||
                    blocked === "thread was active moments ago"
                  ) {
                    repoWaitingOnSession = true;
                  }
                  return keep(blocked);
                }
                if (branch.worktreePath !== null) {
                  const worktreeExists = yield* fs
                    .exists(branch.worktreePath)
                    .pipe(Effect.orElseSucceed(() => false));
                  if (worktreeExists) {
                    yield* git.removeWorktree({ cwd, path: branch.worktreePath, force: false });
                    changed = true;
                    repoEntries.push({
                      ...entry,
                      kind: "worktree",
                      path: branch.worktreePath,
                      outcome: "removed",
                      reason: "Merged into main or master",
                    });
                  } else {
                    // The checkout is already gone; drop its stale registration so the branch can go.
                    yield* git.pruneWorktrees({ cwd }).pipe(Effect.ignoreCause({ log: true }));
                  }
                }
                const latest = (yield* readBranches(cwd, branch.name)).find(
                  (candidate) => candidate.name === branch.name,
                );
                if (latest?.sha !== branch.sha || latest.worktreePath !== null)
                  return keep("branch or checkout changed since check");
                if (!enabled(yield* settingsService.getSettings, project.id))
                  return keep("automatic cleanup is disabled");
                yield* git.deleteLocalBranch({
                  cwd,
                  refName: branch.name,
                  expectedHeadSha: branch.sha,
                });
                changed = true;
                repoEntries.push({
                  ...entry,
                  outcome: "removed",
                  reason: "Merged into main or master",
                });
              });
              yield* withWorkspaceLease(branch.worktreePath ?? cwd, remove);
            }).pipe(
              Effect.catch((error) =>
                Effect.sync(() => {
                  repoWaitingOnSession = true;
                  repoEntries.push({
                    ...entry,
                    outcome: "failed",
                    reason: cleanupFailureReason(error),
                  });
                }),
              ),
            );
          }
          if (changed) yield* gitManager.invalidateStatus(cwd);
        }).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              repoEntries.push({
                ...projectEntry,
                reason: cleanupFailureReason(error),
              });
            }),
          ),
          Effect.map(() => ({
            waitingOnSession: repoWaitingOnSession,
            waitingOnTerminal: repoWaitingOnTerminal,
          })),
        );
      },
      { concurrency: MERGED_BRANCH_PROJECT_CONCURRENCY },
    );
    yield* Effect.annotateCurrentSpan({
      "cleanup.repositories": targets.length,
      "cleanup.automaticPrLookups": prLookups,
      "cleanup.prDeferred": prDeferred,
    });
    for (const slot of orderedSlots) {
      entries.push(...slot.entries);
    }
    for (const outcome of repoOutcomes) {
      if (outcome.waitingOnSession) waitingOnSession = true;
      if (outcome.waitingOnTerminal) waitingOnTerminal = true;
    }
    return { waitingOnSession, waitingOnTerminal };
  });

  const deleteGitRefsByPrefix = Effect.fn("StorageCleanup.deleteGitRefsByPrefix")(function* (
    targets: ReadonlyMap<string, ReadonlySet<string>>,
    fallbackPatterns: ReadonlyArray<string>,
    logLabel: string,
  ) {
    if (targets.size === 0) return;
    const repositories = new Map<string, { cwd: string; prefixes: Set<string> }>();
    for (const [cwd, prefixes] of targets) {
      yield* Effect.gen(function* () {
        if (!(yield* fs.exists(cwd))) return;
        const result = yield* git.execute({
          operation: "StorageCleanup.refRepository",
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
          Effect.logWarning(`${logLabel} repository inspection failed`, { cause }),
        ),
      );
    }
    for (const [, { cwd, prefixes }] of repositories) {
      yield* Effect.gen(function* () {
        const patterns =
          prefixes.size <= 64
            ? [...prefixes].map((prefix) => prefix.replace(/\/+$/, ""))
            : [...fallbackPatterns];
        const result = yield* git.execute({
          operation: "StorageCleanup.listOwnedRefs",
          cwd,
          args: ["for-each-ref", "--format=%(refname)", ...patterns],
          maxOutputBytes: 16 * 1024 * 1024,
        });
        const refs = result.stdout
          .split("\n")
          .map((line) => line.trim())
          .filter(
            (ref) =>
              ref !== "" &&
              [...prefixes].some((prefix) =>
                prefix.endsWith("/") ? ref.startsWith(prefix) : ref === prefix,
              ),
          );
        if (refs.length === 0) return;
        yield* git.execute({
          operation: "StorageCleanup.deleteOwnedRefs",
          cwd,
          args: ["update-ref", "--no-deref", "-z", "--stdin"],
          stdin: refs.map((ref) => `delete ${ref}\0\0`).join(""),
        });
        yield* Effect.logInfo(`storage cleanup removed ${logLabel}`, { refCount: refs.length });
      }).pipe(Effect.catch((cause) => Effect.logWarning(`${logLabel} cleanup failed`, { cause })));
    }
  });

  const cleanCompletedWorkspacePreparations = Effect.fn(
    "StorageCleanup.cleanCompletedWorkspacePreparations",
  )(function* () {
    // Capture baseline refs for deleted threads' preparations before deleting their rows.
    const deletedPrepRows = yield* sql<{ payloadJson: string }>`
      SELECT p.payload_json AS "payloadJson"
      FROM workspace_preparations p
      JOIN orchestration_v2_projection_threads t ON t.thread_id = p.thread_id
      WHERE t.deleted_at IS NOT NULL
        AND json_valid(p.payload_json)
        AND NOT EXISTS (
          SELECT 1 FROM json_each(p.payload_json, '$.resources') r
          WHERE json_extract(r.value, '$.ready') IS NOT 1
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs run
          WHERE run.thread_id = p.thread_id
            AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        )
        AND NOT EXISTS (
          SELECT 1 FROM workspace_restores wr
          WHERE wr.thread_id = p.thread_id AND wr.stage != 'complete'
        )
    `.pipe(NodeSqliteClient.readOnly);
    const prepBaselineTargets = new Map<string, Set<string>>();
    for (const row of deletedPrepRows) {
      if (typeof row.payloadJson !== "string") continue;
      const decoded = yield* decodeCleanupPreparation(row.payloadJson).pipe(Effect.option);
      if (Option.isNone(decoded) || decoded.value.id === undefined) continue;
      const prefix = `refs/t3/workspace-baselines/${decoded.value.id}/`;
      for (const resource of decoded.value.resources ?? []) {
        const cwd = resource.source?.identity?.commonDir ?? resource.path;
        if (!cwd || isWslSharePath(cwd)) continue;
        const key = path.resolve(cwd);
        const set = prepBaselineTargets.get(key) ?? new Set<string>();
        set.add(prefix);
        prepBaselineTargets.set(key, set);
      }
    }
    yield* deleteGitRefsByPrefix(
      prepBaselineTargets,
      ["refs/t3/workspace-baselines/"],
      "workspace baseline refs",
    );
    // Preparations stay durable only until their thread binds a workspace or is deleted.
    yield* sql`
      DELETE FROM workspace_preparations
      WHERE json_valid(payload_json)
        AND NOT EXISTS (
          SELECT 1 FROM json_each(payload_json, '$.resources') r
          WHERE json_extract(r.value, '$.ready') IS NOT 1
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs run
          WHERE run.thread_id = workspace_preparations.thread_id
            AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        )
        AND NOT EXISTS (
          SELECT 1 FROM workspace_restores wr
          WHERE wr.thread_id = workspace_preparations.thread_id AND wr.stage != 'complete'
        )
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads t
          WHERE t.thread_id = workspace_preparations.thread_id
            AND (
              t.deleted_at IS NOT NULL
              OR (json_valid(t.payload_json) AND json_extract(t.payload_json, '$.workspace') IS NOT NULL)
            )
        )
    `;
  });
  // Rows leave in short transactions so a large backlog never holds the writer for long.
  const CHECKPOINT_ROW_BATCH_SIZE = 50;
  const cleanCheckpointRefs = Effect.fn("StorageCleanup.cleanCheckpointRefs")(function* () {
    // Forks display their source history even after its thread is deleted. Keep
    // that ancestry, including deleted intermediate forks and archived children.
    const rows = yield* sql<{
      threadId: string;
      worktreePath: string | null;
      workspaceRoot: string | null;
      ownerScopeId: string | null;
      scopeId: string | null;
      cwd: string | null;
      repositoryPath: string | null;
      repositoryScope: number | null;
      hasWorkspaceResources: number | null;
    }>`
      WITH RECURSIVE deleted_candidates AS MATERIALIZED (
        SELECT t.thread_id,
          t.project_id,
          CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.worktreePath') END
            AS "worktreePath"
        FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_effect_outbox e
            WHERE e.thread_id = t.thread_id AND e.status IN ('pending', 'running')
          )
      ), retained_checkpoint_threads(thread_id) AS (
        SELECT CASE WHEN json_valid(t.payload_json)
          THEN json_extract(t.payload_json, '$.forkedFrom.threadId') END
        FROM orchestration_v2_projection_threads t
        WHERE EXISTS (SELECT 1 FROM deleted_candidates)
          AND t.deleted_at IS NULL
          AND (CASE WHEN json_valid(t.payload_json)
            THEN json_extract(t.payload_json, '$.forkedFrom.type') END) = 'run'
          AND CASE WHEN json_valid(t.payload_json)
            THEN json_extract(t.payload_json, '$.forkedFrom.threadId') END IS NOT NULL
        UNION
        SELECT json_extract(t.payload_json, '$.forkedFrom.threadId')
        FROM orchestration_v2_projection_threads t
        JOIN retained_checkpoint_threads retained ON retained.thread_id = t.thread_id
        WHERE json_valid(t.payload_json)
          AND json_extract(t.payload_json, '$.forkedFrom.type') = 'run'
          AND json_extract(t.payload_json, '$.forkedFrom.threadId') IS NOT NULL
      ), cleanup_scopes AS MATERIALIZED (
      SELECT d.thread_id AS "threadId",
        d."worktreePath" AS "worktreePath",
        p.workspace_root AS "workspaceRoot", s.scope_id AS "scopeId",
        json_extract(s.payload_json, '$.cwd') AS cwd, s.payload_json AS scope_json,
        json_type(s.payload_json, '$.repositoryPath') = 'text' AS "repositoryScope",
        (json_type(s.payload_json, '$.workspace.resources') = 'array'
          AND json_array_length(s.payload_json, '$.workspace.resources') > 0) AS "hasWorkspaceResources"
      FROM deleted_candidates d
      LEFT JOIN projection_projects p ON p.project_id = d.project_id
      LEFT JOIN orchestration_v2_projection_checkpoint_scopes s ON s.thread_id = d.thread_id
      WHERE d.thread_id NOT IN (SELECT thread_id FROM retained_checkpoint_threads)
      )
      SELECT threadId, worktreePath, workspaceRoot, scopeId AS "ownerScopeId", scopeId, cwd,
        NULL AS "repositoryPath", repositoryScope, hasWorkspaceResources
      FROM cleanup_scopes
      UNION ALL
      SELECT c.threadId, NULL, NULL, c.scopeId AS "ownerScopeId",
        c.scopeId || ':resource:' || json_extract(r.value, '$.id'),
        json_extract(r.value, '$.checkoutRoot'), json_extract(r.value, '$.identity.commonDir'),
        1 AS "repositoryScope", 0 AS "hasWorkspaceResources"
      FROM cleanup_scopes c, json_each(c.scope_json, '$.workspace.resources') r
    `.pipe(NodeSqliteClient.readOnly);
    const targets = new Map<string, Set<string>>();
    // A scope's rows are the only record of its ref prefix, so they go only once a complete
    // listing of the repository holding its refs has been cleaned. Git answers from an enclosing
    // repository when a nested one is gone, so that repository must be the checkout rooted at
    // the scope's cwd or, for a thread worktree that no longer exists, at the project's.
    const scopeIdByPrefix = new Map<string, string>();
    const requiredScopeIdsByOwner = new Map<string, Set<string>>();
    const checkouts = new Map<
      string,
      Array<{ scopeId: string; removedWorktree: string | null; isCommonDir: boolean }>
    >();
    const cleanedScopeIds = new Set<string>();
    for (const row of rows) {
      // Derive ownership from tombstones, never from absence in this database:
      // another T3 home can own refs in the same Git repository.
      const prefixes = [`refs/t3/checkpoints/${Base64Url.encode(row.threadId)}/turn/`];
      if (row.scopeId !== null) {
        // Multi-repository scopes store refs exclusively under `:resource:` prefixes, never bare scopeId.
        if (row.ownerScopeId !== null && !row.hasWorkspaceResources) {
          const required = requiredScopeIdsByOwner.get(row.ownerScopeId) ?? new Set<string>();
          required.add(row.scopeId);
          requiredScopeIdsByOwner.set(row.ownerScopeId, required);
        }
        prefixes.push(
          (yield* checkpointRefForScopeOrdinal({
            scopeId: CheckpointScopeId.make(row.scopeId),
            ordinalWithinScope: 0,
          })).slice(0, -1),
        );
        scopeIdByPrefix.set(prefixes[1]!, row.scopeId);
        const scopeCwd =
          row.cwd !== null && !isWslSharePath(row.cwd) ? path.resolve(row.cwd) : null;
        if (scopeCwd !== null) {
          const own = checkouts.get(scopeCwd) ?? [];
          own.push({ scopeId: row.scopeId, removedWorktree: null, isCommonDir: false });
          checkouts.set(scopeCwd, own);
          if (
            !row.repositoryScope &&
            row.worktreePath !== null &&
            row.workspaceRoot !== null &&
            !isWslSharePath(row.workspaceRoot) &&
            path.resolve(row.worktreePath) === scopeCwd
          ) {
            const root = path.resolve(row.workspaceRoot);
            const shared = checkouts.get(root) ?? [];
            shared.push({ scopeId: row.scopeId, removedWorktree: scopeCwd, isCommonDir: false });
            checkouts.set(root, shared);
          }
        }
        if (row.repositoryPath !== null && !isWslSharePath(row.repositoryPath)) {
          const repoDir = path.resolve(row.repositoryPath);
          const shared = checkouts.get(repoDir) ?? [];
          shared.push({ scopeId: row.scopeId, removedWorktree: scopeCwd, isCommonDir: true });
          checkouts.set(repoDir, shared);
        }
      }
      // A worktree may already be gone; its refs live in the shared repository.
      for (const cwd of [row.cwd, row.repositoryPath, row.worktreePath, row.workspaceRoot]) {
        if (cwd === null || isWslSharePath(cwd)) continue;
        const key = path.resolve(cwd);
        const owned = targets.get(key) ?? new Set<string>();
        for (const prefix of prefixes) owned.add(prefix);
        targets.set(key, owned);
      }
    }
    const repositories = new Map<
      string,
      { cwd: string; prefixes: Set<string>; scopeIds: Set<string> }
    >();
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
        const repository = repositories.get(commonDir) ?? {
          cwd,
          prefixes: new Set<string>(),
          scopeIds: new Set<string>(),
        };
        for (const prefix of prefixes) repository.prefixes.add(prefix);
        repositories.set(commonDir, repository);
        const scopes = checkouts.get(cwd);
        if (scopes === undefined) return;
        const realCwd = yield* fs.realPath(cwd);
        let topLevelMatches: boolean | undefined;
        for (const { scopeId, removedWorktree, isCommonDir } of scopes) {
          if (isCommonDir) {
            if (
              realCwd === commonDir &&
              (removedWorktree === null || !(yield* fs.exists(removedWorktree)))
            )
              repository.scopeIds.add(scopeId);
            continue;
          }
          if (topLevelMatches === undefined) {
            const root = yield* git.execute({
              operation: "StorageCleanup.checkpointCheckoutRoot",
              cwd,
              args: ["rev-parse", "--path-format=absolute", "--show-toplevel"],
              allowNonZeroExit: true,
            });
            topLevelMatches =
              root.exitCode === 0 &&
              !root.stdoutTruncated &&
              (yield* fs.realPath(root.stdout.trim())) === realCwd;
          }
          if (topLevelMatches && (removedWorktree === null || !(yield* fs.exists(removedWorktree))))
            repository.scopeIds.add(scopeId);
        }
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("checkpoint repository inspection failed", { cause }),
        ),
      );
    }
    for (const [commonDir, { cwd, prefixes, scopeIds }] of repositories) {
      yield* Effect.gen(function* () {
        yield* CheckpointCaptureIndex.removeForScopes(fs, path, commonDir, prefixes);
        // Small sets of deleted scopes need not enumerate active threads' refs.
        // For large sets, retain the single broad query rather than spawning
        // multiple Git processes or building an unbounded command line.
        const patterns =
          prefixes.size <= 64
            ? [...prefixes].map((prefix) => prefix.slice(0, -1))
            : ["refs/t3/checkpoints/", "refs/t3/orchestration-v2/checkpoints/"];
        const result = yield* git.execute({
          operation: "StorageCleanup.listCheckpointRefs",
          cwd,
          args: ["for-each-ref", "--format=%(refname)", ...patterns],
          maxOutputBytes: 16 * 1024 * 1024,
        });
        const refs = result.stdout.split("\n").filter((ref) => {
          const ordinalStart = ref.lastIndexOf("/") + 1;
          return (
            prefixes.has(ref.slice(0, ordinalStart)) &&
            /^(0|[1-9]\d*)$/.test(ref.slice(ordinalStart))
          );
        });
        if (refs.length > 0) {
          yield* git.execute({
            operation: "StorageCleanup.deleteCheckpointRefs",
            cwd,
            // Remove a symbolic checkpoint itself, never its branch/tag target.
            args: ["update-ref", "--no-deref", "-z", "--stdin"],
            stdin: refs.map((ref) => `delete ${ref}\0\0`).join(""),
          });
          yield* Effect.logInfo("storage cleanup removed checkpoint refs", {
            refCount: refs.length,
          });
        }
        // A cut-off listing can hide refs of any scope; the next sweep lists what is left.
        if (result.stdoutTruncated) return;
        for (const scopeId of scopeIds) cleanedScopeIds.add(scopeId);
        // Refs found here prove this repository held the scope, wherever its cwd sat in it.
        for (const ref of refs) {
          const scopeId = scopeIdByPrefix.get(ref.slice(0, ref.lastIndexOf("/") + 1));
          if (scopeId !== undefined) cleanedScopeIds.add(scopeId);
        }
      }).pipe(
        Effect.catch((cause) => Effect.logWarning("checkpoint ref cleanup failed", { cause })),
      );
    }
    const cleaned = [...requiredScopeIdsByOwner.entries()]
      .filter(([, required]) => [...required].every((scopeId) => cleanedScopeIds.has(scopeId)))
      .map(([ownerScopeId]) => ownerScopeId);
    for (let start = 0; start < cleaned.length; start += CHECKPOINT_ROW_BATCH_SIZE) {
      const batch = cleaned.slice(start, start + CHECKPOINT_ROW_BATCH_SIZE);
      // A re-import can restore the thread while Git runs; its rows then stay.
      const stillDeleted = sql`thread_id IN (
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL
      )`;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            DELETE FROM orchestration_v2_projection_checkpoints
            WHERE ${sql.in("scope_id", batch)} AND ${stillDeleted}
          `;
          yield* sql`
            DELETE FROM orchestration_v2_projection_checkpoint_scopes
            WHERE ${sql.in("scope_id", batch)} AND ${stillDeleted}
          `;
        }),
      );
      yield* Effect.yieldNow;
    }
  });

  const cleanDeletedThreadBranches = Effect.fn("StorageCleanup.cleanDeletedThreadBranches")(
    function* (
      serverSettings: ServerSettings,
      entries: StorageCleanupReportEntry[],
      removedDeletedBranches: ReadonlyArray<{
        readonly commonDir: string;
        readonly sourceCwd: string;
        readonly branch: string;
        readonly projectId: ProjectId;
        readonly threadId: ThreadId;
        readonly threadTitle: string;
      }>,
      liveThreads: ReadonlyArray<OrchestrationV2ThreadShell>,
      projects: ReadonlyArray<{ readonly id: ProjectId; readonly workspaceRoot: string }>,
    ) {
      if (!anyWorktreePolicy(serverSettings, (rules) => rules.worktreeOnDelete)) return;
      const deletedRows = yield* sql<{ payload_json: string; workspaceRoot: string }>`
        SELECT t.payload_json, p.workspace_root AS "workspaceRoot"
        FROM orchestration_v2_projection_threads t
        JOIN projection_projects p ON p.project_id = t.project_id
        WHERE t.deleted_at IS NOT NULL
      `.pipe(NodeSqliteClient.readOnly);
      if (deletedRows.length === 0 && removedDeletedBranches.length === 0) return;
      const isWorktreeDevHome =
        (yield* resolveWorktreeT3Home(config.baseDir)) === path.resolve(config.baseDir);
      const managedRoots = yield* Effect.forEach(
        isWorktreeDevHome
          ? [config.worktreesDir]
          : managedWorktreesDirectories(
              serverSettings,
              config.worktreesDir,
              path,
              yield* HostProcess.HomeDirectory,
            ),
        (directory) =>
          fs.realPath(directory).pipe(Effect.orElseSucceed(() => path.resolve(directory))),
      );
      const commonDirCache = new Map<string, string | null>();
      const resolveCommonDirUncached = Effect.fn("StorageCleanup.resolveDeletedBranchRepository")(
        function* (resolved: string) {
          if (!(yield* fs.exists(resolved).pipe(Effect.orElseSucceed(() => false)))) {
            commonDirCache.set(resolved, null);
            return null;
          }
          const result = yield* git
            .execute({
              operation: "StorageCleanup.deletedBranchRepository",
              cwd: resolved,
              args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
              allowNonZeroExit: true,
            })
            .pipe(Effect.orElseSucceed(() => null));
          if (result === null || result.exitCode !== 0 || result.stdout.trim() === "") {
            commonDirCache.set(resolved, null);
            return null;
          }
          const real = yield* fs
            .realPath(result.stdout.trim())
            .pipe(Effect.orElseSucceed(() => path.resolve(result.stdout.trim())));
          commonDirCache.set(resolved, real);
          return real;
        },
      );
      // Skip span creation on cache hits so tight loops in loadProtectedBranches only trace actual lookups.
      const resolveCommonDir = Effect.fnUntraced(function* (cwd: string) {
        if (isWslSharePath(cwd)) return null;
        const resolved = path.resolve(cwd);
        const cached = commonDirCache.get(resolved);
        if (cached !== undefined) return cached;
        return yield* resolveCommonDirUncached(resolved);
      });
      const isThreadDeletionPending = Effect.fn("StorageCleanup.isThreadDeletionPending")(
        function* (threadId: ThreadId) {
          if (pendingSettleScripts.has(threadId)) return true;
          const outbox = yield* sql<{ status: string }>`
            SELECT status FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId} AND status NOT IN ('succeeded', 'cancelled')
            LIMIT 1
          `.pipe(NodeSqliteClient.readOnly);
          if (outbox.length > 0) return true;
          const restores = yield* sql<{ stage: string }>`
            SELECT stage FROM workspace_restores
            WHERE thread_id = ${threadId} AND stage != 'complete'
            LIMIT 1
          `.pipe(NodeSqliteClient.readOnly);
          return restores.length > 0;
        },
      );
      const isManagedPath = Effect.fn("StorageCleanup.isManagedBranchWorktreePath")(function* (
        targetPath: string,
      ) {
        if (isWslSharePath(targetPath)) return false;
        const resolved = path.resolve(targetPath);
        const real = yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
        return managedRoots.some(
          (root) => !isFilesystemRoot(root, path) && (inside(root, resolved) || inside(root, real)),
        );
      });
      type BranchCandidate = {
        readonly commonDir: string;
        readonly sourceCwd: string;
        readonly branch: string;
        readonly projectId: ProjectId;
        readonly threadId: ThreadId;
        readonly threadTitle: string;
      };
      const candidatesByKey = new Map<string, BranchCandidate>();
      const addCandidate = (candidate: BranchCandidate) => {
        if (isMainOrMasterBranch(candidate.branch)) return;
        const key = `${pathKey(candidate.commonDir)}\0${candidate.branch}`;
        if (!candidatesByKey.has(key)) candidatesByKey.set(key, candidate);
      };
      for (const observed of removedDeletedBranches) {
        if (!resolveWorktreeCleanup(serverSettings, observed.projectId).worktreeOnDelete) continue;
        const commonDir = yield* resolveCommonDir(observed.commonDir);
        if (commonDir === null) continue;
        addCandidate({ ...observed, commonDir });
      }
      const deletedThreadMeta = new Map<
        ThreadId,
        { readonly projectId: ProjectId; readonly title: string; readonly busy: boolean }
      >();
      for (const row of deletedRows) {
        if (typeof row.payload_json !== "string") continue;
        const decoded = yield* decodeCleanupThread(row.payload_json).pipe(Effect.option);
        if (Option.isNone(decoded)) continue;
        const thread = decoded.value;
        const busy = yield* isThreadDeletionPending(thread.id);
        deletedThreadMeta.set(thread.id, {
          projectId: thread.projectId,
          title: thread.title,
          busy,
        });
        if (busy) continue;
        if (!resolveWorktreeCleanup(serverSettings, thread.projectId).worktreeOnDelete) continue;
        if (thread.workspace !== undefined) {
          const bindingsByResource = new Map(
            thread.workspace.bindings.map((binding) => [binding.resourceId, binding]),
          );
          for (const resource of thread.workspace.resources) {
            if (
              resource.ownership !== "managed" ||
              resource.identity.gitDir === resource.identity.commonDir
            )
              continue;
            if (!(yield* isManagedPath(resource.checkoutRoot))) continue;
            const commonDir = yield* resolveCommonDir(resource.identity.commonDir);
            if (commonDir === null) continue;
            const binding = bindingsByResource.get(resource.id);
            const sourceCwd = binding?.sourcePathAtBind ?? row.workspaceRoot;
            if (binding?.launchBranch != null) {
              addCandidate({
                commonDir,
                sourceCwd,
                branch: binding.launchBranch,
                projectId: thread.projectId,
                threadId: thread.id,
                threadTitle: thread.title,
              });
            }
            if (binding?.rootId === thread.workspace.primaryRootId && thread.branch !== null) {
              addCandidate({
                commonDir,
                sourceCwd,
                branch: thread.branch,
                projectId: thread.projectId,
                threadId: thread.id,
                threadTitle: thread.title,
              });
            }
          }
        } else if (thread.worktreePath !== null && thread.branch !== null) {
          if (
            pathKey(path.resolve(thread.worktreePath)) === pathKey(path.resolve(row.workspaceRoot))
          )
            continue;
          if (!(yield* isManagedPath(thread.worktreePath))) continue;
          const commonDir = yield* resolveCommonDir(row.workspaceRoot);
          if (commonDir === null) continue;
          addCandidate({
            commonDir,
            sourceCwd: row.workspaceRoot,
            branch: thread.branch,
            projectId: thread.projectId,
            threadId: thread.id,
            threadTitle: thread.title,
          });
        }
      }
      const snapshotRows = yield* sql<{ groupId: string; payloadJson: string }>`
        SELECT group_id AS "groupId", payload_json AS "payloadJson"
        FROM managed_worktree_snapshots
      `.pipe(NodeSqliteClient.readOnly);
      for (const row of snapshotRows) {
        if (typeof row.payloadJson !== "string") continue;
        const decoded = yield* decodeCleanupSnapshot(row.payloadJson).pipe(Effect.option);
        if (Option.isNone(decoded) || decoded.value.threads.length === 0) continue;
        const members = decoded.value.threads.map((member) => deletedThreadMeta.get(member.id));
        if (members.some((meta) => meta === undefined || meta.busy)) continue;
        const primary = members[0]!;
        if (
          members.some(
            (meta) => !resolveWorktreeCleanup(serverSettings, meta!.projectId).worktreeOnDelete,
          )
        )
          continue;
        for (const resource of decoded.value.resources) {
          if (
            !resource.branch ||
            !resource.identity?.commonDir ||
            resource.identity.gitDir === resource.identity.commonDir
          )
            continue;
          const commonDir = yield* resolveCommonDir(resource.identity.commonDir);
          if (commonDir === null) continue;
          addCandidate({
            commonDir,
            sourceCwd: commonDir,
            branch: resource.branch,
            projectId: primary.projectId,
            threadId: decoded.value.threads[0]!.id,
            threadTitle: primary.title,
          });
        }
      }
      if (candidatesByKey.size === 0) return;

      const projectRootById = new Map(
        projects.map((project) => [project.id, project.workspaceRoot]),
      );
      const loadProtectedBranches = Effect.fn("StorageCleanup.deletedBranchProtection")(
        function* () {
          const protectedSet = new Set<string>();
          const protect = (commonDir: string | null, branch: string | null | undefined) => {
            if (commonDir !== null && branch) {
              protectedSet.add(`${pathKey(commonDir)}\0${branch}`);
            }
          };
          const protectWorkspaceBranches = Effect.fnUntraced(function* (thread: {
            readonly branch: string | null;
            readonly workspace?:
              | {
                  readonly primaryRootId: string;
                  readonly resources: ReadonlyArray<{
                    readonly id: string;
                    readonly identity: { readonly commonDir: string };
                  }>;
                  readonly bindings: ReadonlyArray<{
                    readonly resourceId: string;
                    readonly rootId: string;
                    readonly launchBranch: string | null;
                  }>;
                }
              | undefined;
          }) {
            if (thread.workspace === undefined) return false;
            let matchedPrimaryBinding = false;
            const resourcesById = new Map(
              thread.workspace.resources.map((resource) => [resource.id, resource]),
            );
            for (const binding of thread.workspace.bindings) {
              const resource = resourcesById.get(binding.resourceId);
              if (!resource) continue;
              if (binding.rootId === thread.workspace.primaryRootId) {
                matchedPrimaryBinding = true;
              }
              const protectLaunch = binding.launchBranch !== null;
              const protectPrimary =
                binding.rootId === thread.workspace.primaryRootId && thread.branch !== null;
              if (!protectLaunch && !protectPrimary) continue;
              const commonDir = yield* resolveCommonDir(resource.identity.commonDir);
              if (protectLaunch) protect(commonDir, binding.launchBranch);
              if (protectPrimary) protect(commonDir, thread.branch);
            }
            return matchedPrimaryBinding;
          });
          for (const thread of liveThreads) {
            const matchedPrimary = yield* protectWorkspaceBranches(thread);
            if (!matchedPrimary && thread.branch !== null) {
              const root = projectRootById.get(thread.projectId);
              if (root !== undefined) protect(yield* resolveCommonDir(root), thread.branch);
            }
          }
          const liveRows = yield* sql<{ payload_json: string; liveWorkspaceRoot: string }>`
            SELECT t.payload_json, p.workspace_root AS "liveWorkspaceRoot"
            FROM orchestration_v2_projection_threads t
            JOIN projection_projects p ON p.project_id = t.project_id
            WHERE t.deleted_at IS NULL
          `.pipe(NodeSqliteClient.readOnly);
          const liveThreadIds = new Set<string>(liveThreads.map((thread) => thread.id));
          for (const row of liveRows) {
            if (typeof row.payload_json !== "string") continue;
            const decoded = yield* decodeCleanupThread(row.payload_json).pipe(Effect.option);
            if (Option.isNone(decoded)) continue;
            const thread = decoded.value;
            liveThreadIds.add(thread.id);
            const matchedPrimary = yield* protectWorkspaceBranches(thread);
            if (!matchedPrimary && thread.branch !== null) {
              protect(yield* resolveCommonDir(row.liveWorkspaceRoot), thread.branch);
            }
          }
          const liveRevisionBranches = yield* sql<{
            commonDir: string | null;
            branch: string | null;
          }>`
            SELECT DISTINCT json_extract(r.value, '$.identity.commonDir') AS "commonDir",
              json_extract(b.value, '$.launchBranch') AS branch
            FROM orchestration_v2_projection_workspace_revisions w,
              json_each(w.payload_json, '$.resources') r
            JOIN json_each(w.payload_json, '$.bindings') b
              ON json_extract(b.value, '$.resourceId') = json_extract(r.value, '$.id')
            WHERE w.revision_id IN (
              SELECT json_extract(t.payload_json, '$.workspace.id')
              FROM orchestration_v2_projection_threads t
              WHERE t.deleted_at IS NULL
                AND json_valid(t.payload_json)
                AND json_extract(t.payload_json, '$.workspace.id') IS NOT NULL
            )
              AND json_extract(r.value, '$.identity.commonDir') IS NOT NULL
              AND json_extract(b.value, '$.launchBranch') IS NOT NULL
          `.pipe(NodeSqliteClient.readOnly);
          for (const row of liveRevisionBranches) {
            if (row.commonDir && row.branch) {
              protect(yield* resolveCommonDir(row.commonDir), row.branch);
            }
          }
          const livePrepBranches = yield* sql<{
            commonDir: string | null;
            branch: string | null;
          }>`
            SELECT DISTINCT json_extract(r.value, '$.source.identity.commonDir') AS "commonDir",
              json_extract(r.value, '$.branch') AS branch
            FROM workspace_preparations w, json_each(w.payload_json, '$.resources') r
            WHERE EXISTS (
              SELECT 1 FROM orchestration_v2_projection_threads t
              WHERE t.thread_id = w.thread_id AND t.deleted_at IS NULL
            )
              AND json_extract(r.value, '$.source.identity.commonDir') IS NOT NULL
              AND json_extract(r.value, '$.branch') IS NOT NULL
          `.pipe(NodeSqliteClient.readOnly);
          for (const row of livePrepBranches) {
            if (row.commonDir && row.branch) {
              protect(yield* resolveCommonDir(row.commonDir), row.branch);
            }
          }
          const liveSnapshots = yield* sql<{ payloadJson: string }>`
            SELECT payload_json AS "payloadJson" FROM managed_worktree_snapshots
          `.pipe(NodeSqliteClient.readOnly);
          for (const row of liveSnapshots) {
            if (typeof row.payloadJson !== "string") continue;
            const decoded = yield* decodeCleanupSnapshot(row.payloadJson).pipe(Effect.option);
            if (Option.isNone(decoded)) continue;
            if (!decoded.value.threads.some((member) => liveThreadIds.has(member.id))) continue;
            for (const resource of decoded.value.resources) {
              if (resource.identity?.commonDir && resource.branch) {
                protect(yield* resolveCommonDir(resource.identity.commonDir), resource.branch);
              }
            }
          }
          return protectedSet;
        },
      );

      const protectedBranches = yield* loadProtectedBranches();
      const byRepo = new Map<string, BranchCandidate[]>();
      for (const [key, candidate] of candidatesByKey) {
        if (protectedBranches.has(key)) continue;
        const list = byRepo.get(candidate.commonDir) ?? [];
        list.push(candidate);
        byRepo.set(candidate.commonDir, list);
      }
      if (byRepo.size === 0) return;

      const readRepoBranches = (commonDir: string, branch?: string) =>
        git
          .execute({
            operation: "StorageCleanup.deletedLocalBranches",
            cwd: commonDir,
            args: [
              "for-each-ref",
              "--format=%(refname:strip=2)%00%(objectname)%00%(worktreepath)%00",
              branch === undefined ? "refs/heads/" : `refs/heads/${branch}`,
            ],
          })
          .pipe(
            Effect.map((output) => {
              const map = new Map<
                string,
                { readonly sha: string; readonly worktreePath: string | null }
              >();
              if (output.stdoutTruncated) return map;
              const fields = output.stdout.split("\0");
              for (let index = 0; index + 2 < fields.length; index += 3) {
                const name = fields[index]!.trim();
                if (!name) continue;
                map.set(name, {
                  sha: fields[index + 1]!,
                  worktreePath: fields[index + 2] || null,
                });
              }
              return map;
            }),
          );

      for (const [commonDir, candidates] of byRepo) {
        yield* Effect.gen(function* () {
          if (!(yield* fs.exists(commonDir).pipe(Effect.orElseSucceed(() => false)))) return;
          const remote = yield* git
            .resolvePrimaryRemoteName(commonDir)
            .pipe(Effect.orElseSucceed(() => null));
          const remoteDefaultBranch =
            remote === null
              ? null
              : yield* git
                  .execute({
                    operation: "StorageCleanup.deletedBranchDefaultRef",
                    cwd: commonDir,
                    args: ["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`],
                    allowNonZeroExit: true,
                  })
                  .pipe(
                    Effect.map((result) => {
                      const prefix = `refs/remotes/${remote}/`;
                      const ref = result.exitCode === 0 ? result.stdout.trim() : "";
                      return ref.startsWith(prefix) ? ref.slice(prefix.length) : null;
                    }),
                    Effect.orElseSucceed(() => null),
                  );
          let repoBranches = yield* readRepoBranches(commonDir);
          let pruned = false;
          const invalidatedSources = new Set<string>();
          for (const candidate of candidates) {
            if (remoteDefaultBranch !== null && candidate.branch === remoteDefaultBranch) continue;
            let info = repoBranches.get(candidate.branch);
            if (info === undefined) continue;
            if (info.worktreePath !== null) {
              const checkedOutExists = yield* fs
                .exists(info.worktreePath)
                .pipe(Effect.orElseSucceed(() => true));
              if (checkedOutExists) continue;
              if (!pruned) {
                yield* git
                  .pruneWorktrees({ cwd: commonDir })
                  .pipe(Effect.ignoreCause({ log: true }));
                pruned = true;
                repoBranches = yield* readRepoBranches(commonDir);
                info = repoBranches.get(candidate.branch);
                if (info === undefined || info.worktreePath !== null) continue;
              } else {
                continue;
              }
            }
            yield* withWorkspaceLease(
              commonDir,
              Effect.gen(function* () {
                const currentSettings = yield* settingsService.getSettings;
                if (!resolveWorktreeCleanup(currentSettings, candidate.projectId).worktreeOnDelete)
                  return;
                const freshProtected = yield* loadProtectedBranches();
                if (freshProtected.has(`${pathKey(commonDir)}\0${candidate.branch}`)) return;
                const latest = (yield* readRepoBranches(commonDir, candidate.branch)).get(
                  candidate.branch,
                );
                if (latest === undefined || latest.worktreePath !== null) return;
                yield* git.deleteLocalBranch({
                  cwd: commonDir,
                  refName: candidate.branch,
                  force: true,
                });
                invalidatedSources.add(candidate.sourceCwd);
                entries.push({
                  kind: "branch",
                  outcome: "removed",
                  reason: "Thread was deleted",
                  path: candidate.branch,
                  projectPath: candidate.sourceCwd,
                  threadId: candidate.threadId,
                  threadTitle: candidate.threadTitle,
                  bytes: null,
                  files: null,
                });
              }),
            ).pipe(
              Effect.catch((error) =>
                Effect.logWarning("deleted thread branch cleanup failed", {
                  branch: candidate.branch,
                  commonDir,
                  error,
                }),
              ),
            );
          }
          for (const sourceCwd of invalidatedSources) {
            if (yield* fs.exists(sourceCwd).pipe(Effect.orElseSucceed(() => false))) {
              yield* gitManager.invalidateStatus(sourceCwd).pipe(Effect.ignore);
            }
          }
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("deleted thread branch repository cleanup failed", {
              commonDir,
              error,
            }),
          ),
        );
      }
    },
  );

  const cleanDeletedWorkspaceArtifacts = Effect.fn("StorageCleanup.cleanDeletedWorkspaceArtifacts")(
    function* () {
      // Clean `refs/t3/workspace-baselines/<revisionId>/*` owned by deleted threads (excluding live fork ancestry).
      const baselineRows = yield* sql<{
        revisionId: string | null;
        commonDir: string | null;
        workspaceRoot: string | null;
      }>`
        WITH RECURSIVE deleted_candidates AS MATERIALIZED (
          SELECT t.thread_id,
            t.project_id,
            json_extract(t.payload_json, '$.workspace.id') AS revision_id,
            t.payload_json AS thread_json
          FROM orchestration_v2_projection_threads t
          WHERE t.deleted_at IS NOT NULL
            AND json_valid(t.payload_json)
            AND json_extract(t.payload_json, '$.workspace.id') IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_effect_outbox e
              WHERE e.thread_id = t.thread_id AND e.status NOT IN ('succeeded', 'cancelled')
            )
            AND NOT EXISTS (
              SELECT 1 FROM workspace_restores wr
              WHERE wr.thread_id = t.thread_id AND wr.stage != 'complete'
            )
        ), live_threads(revision_id, forked_from_thread_id) AS MATERIALIZED (
          SELECT
            json_extract(live.payload_json, '$.workspace.id'),
            CASE
              WHEN json_extract(live.payload_json, '$.forkedFrom.type') = 'run'
              THEN json_extract(live.payload_json, '$.forkedFrom.threadId')
            END
          FROM orchestration_v2_projection_threads live
          WHERE EXISTS (SELECT 1 FROM deleted_candidates)
            AND live.deleted_at IS NULL
            AND json_valid(live.payload_json)
            AND (
              json_extract(live.payload_json, '$.workspace.id') IS NOT NULL
              OR json_extract(live.payload_json, '$.forkedFrom.type') = 'run'
            )
        ), retained_checkpoint_threads(thread_id) AS (
          SELECT forked_from_thread_id
          FROM live_threads
          WHERE forked_from_thread_id IS NOT NULL
          UNION
          SELECT json_extract(t.payload_json, '$.forkedFrom.threadId')
          FROM orchestration_v2_projection_threads t
          JOIN retained_checkpoint_threads retained ON retained.thread_id = t.thread_id
          WHERE json_valid(t.payload_json)
            AND json_extract(t.payload_json, '$.forkedFrom.type') = 'run'
            AND json_extract(t.payload_json, '$.forkedFrom.threadId') IS NOT NULL
        ), live_revisions(revision_id) AS (
          SELECT revision_id FROM live_threads WHERE revision_id IS NOT NULL
        ), deleted_revisions AS (
          SELECT d.revision_id,
            d.thread_json,
            p.workspace_root
          FROM deleted_candidates d
          LEFT JOIN projection_projects p ON p.project_id = d.project_id
          WHERE d.thread_id NOT IN (SELECT thread_id FROM retained_checkpoint_threads)
            AND d.revision_id NOT IN (SELECT revision_id FROM live_revisions)
        )
        SELECT d.revision_id AS "revisionId",
          json_extract(r.value, '$.identity.commonDir') AS "commonDir",
          d.workspace_root AS "workspaceRoot"
        FROM deleted_revisions d, json_each(d.thread_json, '$.workspace.resources') r
      `.pipe(NodeSqliteClient.readOnly);
      const baselineTargets = new Map<string, Set<string>>();
      for (const row of baselineRows) {
        if (!row.revisionId) continue;
        const prefix = `refs/t3/workspace-baselines/${row.revisionId}/`;
        for (const cwd of [row.commonDir, row.workspaceRoot]) {
          if (!cwd || isWslSharePath(cwd)) continue;
          const key = path.resolve(cwd);
          const owned = baselineTargets.get(key) ?? new Set<string>();
          owned.add(prefix);
          baselineTargets.set(key, owned);
        }
      }
      yield* deleteGitRefsByPrefix(
        baselineTargets,
        ["refs/t3/workspace-baselines/"],
        "workspace baseline refs",
      );

      // Clean `managed_worktree_snapshots` and `refs/t3/worktree-cleanup/*` once every member thread is deleted.
      const snapshotRows = yield* sql<{ groupId: string; payloadJson: string }>`
        SELECT group_id AS "groupId", payload_json AS "payloadJson"
        FROM managed_worktree_snapshots
      `.pipe(NodeSqliteClient.readOnly);
      if (snapshotRows.length > 0) {
        const threadStateRows = yield* sql<{ threadId: string; deleted: number }>`
          SELECT thread_id AS "threadId", 0 AS deleted
          FROM orchestration_v2_projection_threads
            INDEXED BY orchestration_v2_projection_threads_project_settled_idx
          WHERE deleted_at IS NULL
          UNION ALL
          SELECT thread_id, 1
          FROM orchestration_v2_projection_threads
            INDEXED BY orchestration_v2_projection_threads_deleted_idx
          WHERE deleted_at IS NOT NULL
        `.pipe(NodeSqliteClient.readOnly);
        const deletedThreadIds = new Set(
          threadStateRows.filter((row) => row.deleted === 1).map((row) => row.threadId),
        );
        const busyRows = yield* sql<{ threadId: string }>`
          SELECT thread_id AS "threadId" FROM orchestration_v2_effect_outbox
          WHERE status NOT IN ('succeeded', 'cancelled')
          UNION
          SELECT thread_id AS "threadId" FROM workspace_restores
          WHERE stage != 'complete'
        `.pipe(NodeSqliteClient.readOnly);
        const busyThreadIds = new Set(busyRows.map((row) => row.threadId));
        const cleanupRefTargets = new Map<string, Set<string>>();
        const removableSnapshotIds: string[] = [];
        for (const row of snapshotRows) {
          if (typeof row.payloadJson !== "string") continue;
          const decoded = yield* decodeCleanupSnapshot(row.payloadJson).pipe(Effect.option);
          if (Option.isNone(decoded) || decoded.value.threads.length === 0) continue;
          if (
            !decoded.value.threads.every(
              (member) => deletedThreadIds.has(member.id) && !busyThreadIds.has(member.id),
            )
          )
            continue;
          removableSnapshotIds.push(row.groupId);
          for (const resource of decoded.value.resources) {
            if (!resource.ref?.startsWith("refs/t3/worktree-cleanup/")) continue;
            const cwd = resource.identity?.commonDir;
            if (!cwd || isWslSharePath(cwd)) continue;
            const key = path.resolve(cwd);
            const owned = cleanupRefTargets.get(key) ?? new Set<string>();
            owned.add(resource.ref);
            cleanupRefTargets.set(key, owned);
          }
        }
        yield* deleteGitRefsByPrefix(
          cleanupRefTargets,
          ["refs/t3/worktree-cleanup/"],
          "worktree cleanup refs",
        );
        for (const groupId of removableSnapshotIds) {
          yield* sql`DELETE FROM managed_worktree_snapshots WHERE group_id = ${groupId}`;
        }
      }

      // Prune completed workspace cleanup journal entries.
      yield* sql`
        DELETE FROM workspace_cleanup_resources
        WHERE revision_id NOT IN (
          SELECT revision_id FROM workspace_cleanup_resources WHERE stage != 'removed'
        )
      `;
    },
  );
  // Only deleted threads' worktrees wait on session stops: any stop while one waits, or a stop inside one kept for another reason.
  // A deletion stays pending until a sweep that started after it finishes.
  let deletedWorktreeWaits = true;
  let mergedBranchWaitsOnSession = true;
  let worktreeWaitsOnSession = true;
  let waitsOnTerminal = true;
  let keptDeletedWorktrees: ReadonlyArray<string> = [];
  let deletions = 0;
  let sweptDeletions = 0;
  const sweep = Effect.fn("StorageCleanup.sweep")(function* (
    trigger: StorageCleanupReport["trigger"],
    projectIds?: ReadonlySet<ProjectId>,
  ) {
    yield* Effect.annotateCurrentSpan({
      "cleanup.trigger": trigger,
      "cleanup.scope": projectIds ? "projects" : "full",
    });
    const deletionsAtStart = deletions;
    const now = yield* Clock.currentTimeMillis;
    // Per-sweep PR lookups are stale by definition; a manual sweep also clears the
    // cross-sweep negative cache so the user sees fresh answers.
    sweepPullRequests.clear();
    sweepRefreshedDefaultRefs.clear();
    sweepRemoteHeads.clear();
    sweepMergedCommitsByBase.clear();
    if (trigger === "manual") {
      unmergedBranchPrCache.clear();
      unmergedCommitPrCache.clear();
      mergedPrBranchesCache.clear();
      remoteMainHeadsCache.clear();
      remoteDefaultBranchCache.clear();
    }
    for (const [key, entry] of unmergedBranchPrCache)
      // A backwards wall-clock jump would otherwise keep the entry forever.
      if (entry.checkedAt > now || now >= entry.expiresAt) unmergedBranchPrCache.delete(key);
    for (const [key, entry] of unmergedCommitPrCache)
      if (entry.checkedAt > now || now >= entry.expiresAt) unmergedCommitPrCache.delete(key);
    for (const [key, entry] of mergedPrBranchesCache)
      if (entry.checkedAt > now || now >= entry.expiresAt) mergedPrBranchesCache.delete(key);
    for (const [key, entry] of remoteMainHeadsCache)
      if (entry.checkedAt > now || now >= entry.expiresAt) remoteMainHeadsCache.delete(key);
    for (const [key, entry] of remoteDefaultBranchCache)
      if (entry.checkedAt > now || now >= entry.expiresAt) remoteDefaultBranchCache.delete(key);
    const serverSettings = yield* settingsService.getSettings;
    const settings = serverSettings.storageCleanup;
    const entries: StorageCleanupReportEntry[] = [];
    // One sweep reads the full shell snapshot at most once, shared lazily by both cleanups.
    const sharedThreadSnapshot = yield* Effect.cachedWithTTL(readThreads(), (exit) =>
      Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
    );
    yield* cleanCompletedWorkspacePreparations().pipe(
      Effect.catch((cause) =>
        Effect.logWarning("completed workspace preparation cleanup failed", { cause }),
      ),
    );
    const mergedBranches = yield* cleanMergedBranches(
      serverSettings,
      now,
      entries,
      trigger,
      sharedThreadSnapshot,
      projectIds,
    ).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          entries.push({
            kind: "branch",
            outcome: "failed",
            reason: cleanupFailureReason(error),
            path: null,
            projectPath: null,
            threadId: null,
            threadTitle: null,
            bytes: null,
            files: null,
          });
          return { waitingOnSession: true, waitingOnTerminal: false };
        }),
      ),
    );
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
    const deletedWorktrees = yield* cleanWorktrees(
      serverSettings,
      now,
      entries,
      trigger,
      sharedThreadSnapshot,
      projectIds,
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
          return {
            waiting: true,
            waitingOnSession: true,
            waitingOnTerminal: true,
            kept: [],
            removedDeletedBranches: [],
            liveThreads: [],
            projects: [],
          };
        }),
      ),
    );
    yield* cleanDeletedThreadBranches(
      serverSettings,
      entries,
      deletedWorktrees.removedDeletedBranches,
      deletedWorktrees.liveThreads,
      deletedWorktrees.projects,
    ).pipe(
      Effect.catch((cause) => Effect.logWarning("deleted thread branch cleanup failed", { cause })),
    );
    yield* cleanDeletedWorkspaceArtifacts().pipe(
      Effect.catch((cause) =>
        Effect.logWarning("deleted workspace artifact cleanup failed", { cause }),
      ),
    );
    deletedWorktreeWaits = (!!projectIds && deletedWorktreeWaits) || deletedWorktrees.waiting;
    mergedBranchWaitsOnSession =
      (!!projectIds && mergedBranchWaitsOnSession) || mergedBranches.waitingOnSession;
    worktreeWaitsOnSession =
      (!!projectIds && worktreeWaitsOnSession) || deletedWorktrees.waitingOnSession;
    waitsOnTerminal =
      (!!projectIds && waitsOnTerminal) ||
      mergedBranches.waitingOnTerminal ||
      deletedWorktrees.waitingOnTerminal;
    keptDeletedWorktrees = projectIds
      ? [...new Set([...keptDeletedWorktrees, ...deletedWorktrees.kept])]
      : deletedWorktrees.kept;
    sweptDeletions = deletionsAtStart;
    for (const category of [
      {
        kind: "browser-artifacts" as const,
        root: config.browserArtifactsDir,
        days: settings.browserArtifactsAfterDays,
        label: "browser artifacts",
        singularLabel: "browser artifact",
      },
      {
        kind: "logs" as const,
        root: config.logsDir,
        days: settings.logsAfterDays,
        label: "rotated logs",
        singularLabel: "rotated log",
      },
    ]) {
      if (category.days === null) continue;
      const removed = { files: 0, bytes: 0 };
      yield* cleanFiles(category.root, category.days, now, category.kind === "logs", removed).pipe(
        Effect.map(({ files, bytes }) =>
          entries.push({
            kind: category.kind,
            outcome: files > 0 ? "removed" : "kept",
            reason:
              files === 0
                ? "No expired files"
                : `Removed ${files} ${files === 1 ? category.singularLabel : category.label}`,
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
    const latestReport: StorageCleanupReport = {
      trigger,
      startedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      finishedAt: DateTime.formatIso(yield* DateTime.now),
      entries: entries.sort((a, b) => priority(a) - priority(b)).slice(0, REPORT_ENTRY_LIMIT),
      counts,
      bytesFreed,
      omittedCount: Math.max(0, entries.length - REPORT_ENTRY_LIMIT),
    };
    yield* SubscriptionRef.set(reportRef, latestReport);
    return latestReport;
  });
  type MergedBase = Pick<
    PullRequestService.PullRequestMergeEvent,
    "projectId" | "url" | "number" | "baseBranch" | "headBranch"
  >;
  const clearPrCachesFallback = (mergedBranch: string | null) => {
    if (mergedBranch === null) {
      unmergedBranchPrCache.clear();
    } else {
      for (const [key, entry] of unmergedBranchPrCache) {
        if (entry.branch === mergedBranch) unmergedBranchPrCache.delete(key);
      }
    }
    mergedPrBranchesCache.clear();
    remoteMainHeadsCache.clear();
  };
  // Inner git.execute traces actual repo lookups; avoid empty-cache wrapper spans on PR merges.
  const invalidatePrCachesForMerge = Effect.fnUntraced(
    function* (merge: MergedBase) {
      unmergedCommitPrCache.clear();
      if (
        unmergedBranchPrCache.size === 0 &&
        mergedPrBranchesCache.size === 0 &&
        remoteMainHeadsCache.size === 0
      )
        return;
      const mergedBranch = merge.headBranch?.trim() || null;
      // Only skip repo lookup when mergedPrBranchesCache and remoteMainHeadsCache are empty and no unmerged branch matches.
      if (
        mergedPrBranchesCache.size === 0 &&
        remoteMainHeadsCache.size === 0 &&
        mergedBranch !== null
      ) {
        let hasMatchingBranch = false;
        for (const entry of unmergedBranchPrCache.values()) {
          if (entry.branch === mergedBranch) {
            hasMatchingBranch = true;
            break;
          }
        }
        if (!hasMatchingBranch) return;
      }
      const project = (yield* projectStore.listShells()).find(
        (entry) => entry.id === merge.projectId,
      );
      let common: string | null = null;
      if (project !== undefined && (yield* fs.exists(project.workspaceRoot))) {
        const result = yield* git
          .execute({
            operation: "StorageCleanup.invalidateMergedRepository",
            cwd: project.workspaceRoot,
            args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
            allowNonZeroExit: true,
          })
          .pipe(Effect.option);
        if (Option.isSome(result) && result.value.exitCode === 0) {
          const trimmed = result.value.stdout.trim();
          if (trimmed.length > 0) common = trimmed;
        }
      }
      if (common === null) {
        clearPrCachesFallback(mergedBranch);
        return;
      }
      const commonKey = pathKey(common);
      for (const [key, entry] of unmergedBranchPrCache) {
        if (
          (pathKey(entry.common) === commonKey || entry.projectId === merge.projectId) &&
          (mergedBranch === null || entry.branch === mergedBranch)
        ) {
          unmergedBranchPrCache.delete(key);
        }
      }
      for (const [key, entry] of mergedPrBranchesCache) {
        if (pathKey(entry.common) === commonKey || entry.projectId === merge.projectId) {
          mergedPrBranchesCache.delete(key);
        }
      }
      for (const [key, entry] of remoteMainHeadsCache) {
        if (pathKey(entry.common) === commonKey || entry.projectId === merge.projectId) {
          remoteMainHeadsCache.delete(key);
        }
      }
    },
    (effect, merge) =>
      effect.pipe(
        Effect.catch(() =>
          Effect.sync(() => {
            clearPrCachesFallback(merge.headBranch?.trim() || null);
          }),
        ),
      ),
  );
  const synchronizedMerges = new Set<string>();
  const synchronizeMergedBase = Effect.fn("StorageCleanup.synchronizeMergedBase")(
    function* (merge: MergedBase) {
      const branch = merge.baseBranch;
      if (branch !== "main" && branch !== "master") return;
      const project = (yield* projectStore.listShells()).find(
        (entry) => entry.id === merge.projectId,
      );
      const repository = GitManager.pullRequestRepositoryKey(merge.url);
      if (project === undefined || repository === null) return;
      const cwd = project.workspaceRoot;
      if (!(yield* fs.exists(cwd))) return;
      const repositoryCheck = yield* git.execute({
        operation: "StorageCleanup.synchronizeMergedBase",
        cwd,
        args: ["rev-parse", "--is-inside-work-tree"],
        allowNonZeroExit: true,
      });
      if (repositoryCheck.exitCode !== 0 || repositoryCheck.stdout.trim() !== "true") return;
      const execute = (args: string[], directory = cwd) =>
        git.execute({
          operation: "StorageCleanup.synchronizeMergedBase",
          cwd: directory,
          args,
        });
      const readBranch = Effect.fn("StorageCleanup.readMergedBase")(function* () {
        const result = yield* execute([
          "for-each-ref",
          "--format=%(refname)%00%(objectname)%00%(worktreepath)%00%(upstream:remotename)%00%(upstream:remoteref)",
          `refs/heads/${branch}`,
        ]);
        if (result.stdoutTruncated) return null;
        const [ref, sha, checkout, remote, upstream] = result.stdout.trimEnd().split("\0");
        return ref === `refs/heads/${branch}` && sha !== undefined
          ? { sha, checkout: checkout || null, remote: remote || null, upstream: upstream || null }
          : null;
      });
      const before = yield* readBranch();
      if (
        before === null ||
        (before.upstream !== null && before.upstream !== `refs/heads/${branch}`)
      )
        return;
      const matches = Effect.fn("StorageCleanup.matchesMergedRepository")(function* (
        remote: string,
      ) {
        const url = yield* git.readConfigValue(cwd, `remote.${remote}.url`);
        return (
          url !== null &&
          sourceControlDefinitions.canonicalRepositoryKey(
            sourceControlDefinitions.repositoryKeyFromRemote(url),
          ) === sourceControlDefinitions.canonicalRepositoryKey(repository)
        );
      });
      let remote = before.remote;
      if (remote !== null) {
        if (!(yield* matches(remote))) return;
      } else {
        const names = (yield* execute(["remote"])).stdout.trim().split(/\r?\n/).filter(Boolean);
        const matching = yield* Effect.filter(names, matches);
        remote = matching.includes("origin")
          ? "origin"
          : matching.length === 1
            ? matching[0]!
            : null;
      }
      if (remote === null) return;
      const common = (yield* execute([
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ])).stdout.trim();
      const key = `${common}\0${repository}\0${merge.number}\0${branch}`;
      if (synchronizedMerges.has(key)) return;
      yield* git.fetchRemoteTrackingBranch({ cwd, remoteName: remote, remoteBranch: branch });
      const target = (yield* git.resolveCommit({
        cwd,
        revision: `refs/remotes/${remote}/${branch}`,
      })).commitSha;
      const result = yield* withWorkspaceLease(
        before.checkout ?? cwd,
        Effect.gen(function* () {
          const current = yield* readBranch();
          if (
            current === null ||
            current.sha !== before.sha ||
            current.checkout !== before.checkout
          )
            return "branch changed";
          if (current.sha === target) return "up to date";
          const ancestor = yield* git.execute({
            operation: "StorageCleanup.synchronizeMergedBase",
            cwd,
            args: ["merge-base", "--is-ancestor", current.sha, target],
            allowNonZeroExit: true,
          });
          if (ancestor.exitCode !== 0) return "local commits or ancestry unavailable";
          if (current.checkout !== null) {
            const checkout = current.checkout;
            if (yield* hasTerminal(checkout)) return "open terminal";
            const snapshot = yield* readThreads();
            const roots = new Map(
              snapshot.projects.map((entry) => [entry.id, entry.workspaceRoot]),
            );
            const now = yield* Clock.currentTimeMillis;
            const currentSettings = yield* settingsService.getSettings;
            if (
              snapshot.threads.some((thread) => {
                const workspace = thread.worktreePath ?? roots.get(thread.projectId);
                return (
                  workspace !== undefined &&
                  (pathKey(workspace) === pathKey(checkout) || inside(checkout, workspace)) &&
                  !threadIdle(thread, now, currentSettings)
                );
              })
            )
              return "active work";
            const sessions = yield* sql<{
              payload_json: string;
            }>`SELECT payload_json FROM orchestration_v2_projection_provider_sessions WHERE status != 'stopped'`.pipe(
              NodeSqliteClient.readOnly,
            );
            for (const row of sessions) {
              const session = yield* decodeCleanupSession(row.payload_json);
              if (
                (pathKey(session.cwd) === pathKey(checkout) || inside(checkout, session.cwd)) &&
                (yield* providerSessions.isLive(session.id))
              )
                return "live provider session";
            }
            const directory = (yield* execute(
              ["rev-parse", "--absolute-git-dir"],
              checkout,
            )).stdout.trim();
            if (yield* fs.exists(path.join(directory, "locked"))) return "locked worktree";
            const changes = yield* execute(
              ["status", "--porcelain=v1", "-z", "--untracked-files=normal"],
              checkout,
            );
            if (changes.stdoutTruncated || changes.stdout.length > 0) return "uncommitted changes";
            if (yield* branchChanged(checkout, branch)) return "checkout changed";
            yield* execute(
              [
                "merge",
                "--ff-only",
                "--no-edit",
                "--no-autostash",
                "--no-overwrite-ignore",
                target,
              ],
              checkout,
            );
          } else {
            yield* execute(["update-ref", `refs/heads/${branch}`, target, current.sha]);
          }
          yield* gitManager.invalidateStatus(cwd);
          if (current.checkout !== null && current.checkout !== cwd)
            yield* gitManager.invalidateStatus(current.checkout);
          return "updated";
        }),
      );
      if (result === "updated" || result === "up to date") {
        if (synchronizedMerges.size >= REPORT_ENTRY_LIMIT)
          synchronizedMerges.delete(synchronizedMerges.values().next().value!);
        synchronizedMerges.add(key);
      }
      yield* Effect.logInfo("Post-merge local base synchronization", { branch, result });
    },
    Effect.catch((error) =>
      Effect.logWarning("Post-merge local base synchronization failed", { errorTag: error._tag }),
    ),
  );

  const automaticSweepQueued = yield* Ref.make<Set<ProjectId> | "full" | null>(null);
  // A slow automatic sweep defers the next one, so background sweeps never run back to back.
  // Monotonic time keeps the deadline independent of wall-clock steps in either direction.
  let nextAutomaticSweepAllowedAtNanos = 0n;
  type SweepRequest = {
    completion?: Deferred.Deferred<StorageCleanupReport, ServerSettingsError>;
    merge?: MergedBase;
  };
  const handledMerges = new Map<
    string,
    {
      readonly headBranch: string | null;
      readonly baseBranch: string | null;
      readonly handledAt: number;
    }
  >();
  // Annotated to break the inference cycle: the delayed re-arm below closes over the worker.
  const worker: DrainableWorker<SweepRequest> = yield* makeDrainableWorker(
    ({ completion, merge }: SweepRequest) => {
      if (merge !== undefined) {
        return Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const mergeKey = `${merge.projectId}\0${GitManager.pullRequestRepositoryKey(merge.url) ?? merge.url}\0${merge.number}`;
          const headBranch = merge.headBranch?.trim() || null;
          const baseBranch = merge.baseBranch?.trim() || null;
          const previous = handledMerges.get(mergeKey);
          const previousActive =
            previous !== undefined &&
            previous.handledAt <= now &&
            now - previous.handledAt < MERGED_PR_BRANCHES_CACHE_TTL_MS;
          if (
            previousActive &&
            (previous.headBranch === null || previous.headBranch === headBranch) &&
            (baseBranch === null || previous.baseBranch === baseBranch)
          ) {
            return;
          }
          handledMerges.delete(mergeKey);
          if (handledMerges.size >= REPORT_ENTRY_LIMIT) {
            const oldest = handledMerges.keys().next().value;
            if (oldest !== undefined) handledMerges.delete(oldest);
          }
          handledMerges.set(mergeKey, {
            headBranch: previousActive && previous.headBranch === null ? null : headBranch,
            baseBranch: baseBranch ?? (previousActive ? previous.baseBranch : null),
            handledAt: now,
          });
          yield* invalidatePrCachesForMerge(merge);
          yield* synchronizeMergedBase(merge);
          yield* requestProjectSweep(merge.projectId);
        });
      }
      if (completion !== undefined) {
        return sweep("manual").pipe(
          Effect.exit,
          Effect.flatMap((exit) => Deferred.done(completion, exit).pipe(Effect.asVoid)),
        );
      }
      return Effect.gen(function* () {
        const now = yield* Clock.monotonicTimeNanos;
        if (now < nextAutomaticSweepAllowedAtNanos) {
          // The cooldown moved past this item after it was queued. Wait outside the queue:
          // sleeping here would hold the worker and block a manual sweep behind it.
          yield* scheduleAutomaticSweep(nanosToMillis(nextAutomaticSweepAllowedAtNanos - now));
          return;
        }
        // Queued stays set through the cooldown, so triggers arriving meanwhile coalesce.
        const pending = yield* Ref.getAndSet(automaticSweepQueued, null);
        // Measure the sweep with the monotonic clock: a wall-clock step while it runs would
        // otherwise produce a nonsense duration and cooldown.
        const startedAt = yield* Clock.monotonicTimeNanos;
        const exit = yield* sweep("automatic", pending instanceof Set ? pending : undefined).pipe(
          Effect.provideService(GitVcsDriver.BackgroundGitWork, true),
          Effect.provideService(VcsProcess.Background, true),
          Effect.exit,
        );
        const finishedAt = yield* Clock.monotonicTimeNanos;
        const elapsedMs = nanosToMillis(finishedAt - startedAt);
        if (elapsedMs >= AUTOMATIC_SWEEP_COOLDOWN_TRIGGER_MS)
          nextAutomaticSweepAllowedAtNanos =
            finishedAt +
            BigInt(Math.round(Math.min(AUTOMATIC_SWEEP_MAX_COOLDOWN_MS, elapsedMs) * 1_000_000));
        yield* exit.pipe(
          Effect.asVoid,
          Effect.catchCause((cause) => Effect.logWarning("storage cleanup failed", { cause })),
        );
      });
    },
  );
  // The cooldown is a wait outside the worker queue; the worker itself never sleeps. The delay
  // fiber uses the service scope so callers need no scope in their effect context.
  const sweepScope = yield* Effect.scope;
  const scheduleAutomaticSweep = (delayMs: number) =>
    Effect.forkIn(
      // Cap the wait: a wall-clock step backwards could otherwise push the deadline hours out and
      // wedge every automatic sweep behind it.
      Effect.sleep(Duration.millis(Math.min(delayMs, AUTOMATIC_SWEEP_MAX_COOLDOWN_MS))).pipe(
        Effect.andThen(worker.enqueue({})),
      ),
      sweepScope,
    );
  const requestProjectSweep = (projectId?: ProjectId): Effect.Effect<void> =>
    Ref.modify(automaticSweepQueued, (pending) => {
      const next = !projectId || pending === "full" ? "full" : new Set(pending).add(projectId);
      return [pending !== null, next] as const;
    }).pipe(
      Effect.flatMap((queued) =>
        queued
          ? Effect.void
          : Effect.gen(function* () {
              const now = yield* Clock.monotonicTimeNanos;
              if (now >= nextAutomaticSweepAllowedAtNanos) {
                yield* worker.enqueue({});
                return;
              }
              yield* scheduleAutomaticSweep(nanosToMillis(nextAutomaticSweepAllowedAtNanos - now));
            }),
      ),
    );
  const requestSweep = requestProjectSweep();
  const runNow = Effect.gen(function* () {
    const completion = yield* Deferred.make<StorageCleanupReport, ServerSettingsError>();
    yield* worker.enqueue({ completion });
    return yield* Deferred.await(completion);
  });

  const start = Effect.fn("StorageCleanup.start")(function* () {
    let lastSettings = yield* settingsService.getSettings.pipe(Effect.orDie);
    const mergedBranchCleanupEnabled = () =>
      lastSettings.autoDeleteMergedBranches ||
      Object.values(lastSettings.projectSettingsOverrides).some(
        (override) => override.autoDeleteMergedBranches === true,
      );
    const cleanupEnabled = () =>
      anyWorktreePolicy(lastSettings, worktreeCleanupEnabled) || mergedBranchCleanupEnabled();
    const isTerminalActive = (terminal: TerminalSummary | undefined) =>
      terminal !== undefined && (terminal.status === "starting" || terminal.status === "running");
    const unsubscribe = yield* terminals.subscribeMetadata((event) =>
      Effect.sync(() => {
        if (event.type === "snapshot") {
          liveTerminals.clear();
          for (const terminal of event.terminals) noteTerminal(terminal);
          return false;
        }
        if (event.type === "upsert") {
          const previous = liveTerminals
            .get(event.terminal.threadId)
            ?.get(event.terminal.terminalId);
          const becameInactive =
            (previous === undefined || isTerminalActive(previous)) &&
            !isTerminalActive(event.terminal);
          noteTerminal(event.terminal);
          return becameInactive;
        }
        const threadTerminals = liveTerminals.get(event.threadId);
        const previous = threadTerminals?.get(event.terminalId);
        threadTerminals?.delete(event.terminalId);
        if (threadTerminals?.size === 0) liveTerminals.delete(event.threadId);
        return previous === undefined || isTerminalActive(previous);
      }).pipe(
        Effect.flatMap((shouldRequestSweep) =>
          shouldRequestSweep &&
          cleanupEnabled() &&
          (waitsOnTerminal || deletions !== sweptDeletions)
            ? requestSweep
            : Effect.void,
        ),
      ),
    );
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    const changes = yield* settingsService.subscribeChanges;
    const merges = yield* pullRequests.subscribeMerges;
    const events = engine.streamDomainEvents;
    const backgroundPolicy = yield* Effect.serviceOption(BackgroundPolicy.BackgroundPolicy);
    const periodicSweep = Option.isNone(backgroundPolicy)
      ? requestSweep.pipe(Effect.andThen(worker.drain))
      : backgroundPolicy.value.shouldRunHostWork.pipe(
          Effect.flatMap((allowed) =>
            allowed ? requestSweep.pipe(Effect.andThen(worker.drain)) : Effect.void,
          ),
        );
    const startupDelay = yield* StorageCleanupStartupDelay;
    yield* forkParked(
      Effect.sleep(startupDelay).pipe(
        Effect.andThen(
          periodicSweep.pipe(
            Effect.repeat(Schedule.spaced(PERIODIC_SWEEP_INTERVAL)),
            Effect.asVoid,
          ),
        ),
      ),
    );
    yield* forkParked(
      Stream.runForEach(changes, (settings) => {
        if (
          Equal.equals(settings.storageCleanup, lastSettings.storageCleanup) &&
          Equal.equals(settings.worktreeCleanup, lastSettings.worktreeCleanup) &&
          settings.autoDeleteMergedBranches === lastSettings.autoDeleteMergedBranches &&
          sameProjectWorktreePolicies(settings, lastSettings)
        )
          return Effect.void;
        lastSettings = settings;
        return requestSweep;
      }),
    );
    yield* forkParked(Stream.runForEach(merges, (merge) => worker.enqueue({ merge })));
    yield* forkParked(
      Stream.runForEach(events, (event) => {
        if (
          event.type === "thread.pull-request-link-updated" &&
          event.payload.snapshot?.state === "merged"
        ) {
          return projections.getThreadShell(event.threadId).pipe(
            Effect.flatMap((thread) =>
              thread === null
                ? Effect.void
                : worker.enqueue({
                    merge: {
                      projectId: thread.projectId,
                      url: event.payload.url,
                      number: event.payload.number,
                      baseBranch: event.payload.snapshot!.baseBranch,
                      headBranch: event.payload.snapshot!.headBranch,
                    },
                  }),
            ),
          );
        }
        const sessionWaitPending =
          (mergedBranchCleanupEnabled() && mergedBranchWaitsOnSession) || worktreeWaitsOnSession;
        if (event.type === "thread.deleted") deletions++;
        else if (
          event.type !== "provider-session.updated" ||
          (event.payload.status !== "stopped" && event.payload.status !== "error")
        )
          return Effect.void;
        else if (!sessionWaitPending && !deletedWorktreeWaits && deletions === sweptDeletions) {
          const cwd = pathKey(event.payload.cwd);
          if (
            !keptDeletedWorktrees.some(
              (worktreePath) => pathKey(worktreePath) === cwd || inside(worktreePath, cwd),
            )
          )
            return Effect.void;
        }
        if (event.type === "thread.deleted") return requestProjectSweep(event.payload.projectId);
        if (
          !sessionWaitPending &&
          !anyWorktreePolicy(lastSettings, (rules) => rules.worktreeOnDelete)
        )
          return Effect.void;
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
  Layer.provide(
    WorkspaceCleanup.layer.pipe(
      Layer.provide(
        WorkspaceRepositoryResolver.layer.pipe(Layer.provide(NodePlatformCrypto.layer)),
      ),
    ),
  ),
);
