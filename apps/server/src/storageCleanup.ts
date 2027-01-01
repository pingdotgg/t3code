// oxlint-disable effecttsgo/node-builtin-import -- readdir withFileTypes returns Dirents, which Effect's readDirectory does not
import * as NodeFSP from "node:fs/promises";
import {
  CheckpointScopeId,
  trimAsciiWhitespace,
  type ProjectId,
  ThreadId,
  CommandId,
} from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import {
  OrchestrationV2AppThreadJson,
  OrchestrationV2ProviderSessionJson,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  StorageCleanupReportEntry,
  type ServerSettings,
  type ServerSettingsError,
  type WorktreeCleanupRules,
  type StorageCleanupReport,
} from "@t3tools/contracts/settings";
import type { TaskFolder } from "@t3tools/contracts/workspaceFolders";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { resolveWorktreeT3Home } from "@t3tools/shared/devHome";
import { unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { usageLimitNoticeResetAt } from "@t3tools/shared/orchestrationV2ThreadError";
import { isNetworkPath, isWslSharePath } from "@t3tools/shared/path";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TxRef from "effect/TxRef";
import * as Digest from "effect/crypto/Digest";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as ServerConfig from "./config.ts";
import * as GitManager from "./git/GitManager.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import { checkpointRefForScopeOrdinal } from "./orchestration-v2/CheckpointService.ts";
import * as EffectOutbox from "./orchestration-v2/EffectOutbox.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import { threadHasQueuedTurnStart } from "./orchestration-v2/ThreadSettlementService.ts";
import * as WorktreeBranchSync from "./orchestration-v2/WorktreeBranchSync.ts";
import { MAX_OVERDUE_ARM_MS } from "./orchestration-v2/usageLimitRecovery.ts";
import * as ProcessRunner from "./processRunner.ts";
import { scratchFolderRoot } from "./project/ManagedProjectFolders.ts";
import { providerThreadLogPath } from "./provider/EventNdjsonLogger.ts";
import { forkParked, ParkedWork, withoutParentSpan } from "./serverActivation.ts";
import * as Settings from "./serverSettings.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { isNonRepositoryGitStderr, FETCHED_OBJECTS_LOOSE_LIMIT } from "./vcs/GitVcsDriverCore.ts";
import * as CheckpointCaptureIndex from "./vcs/checkpointCaptureIndex.ts";
import * as CheckpointShadowRepo from "./vcs/checkpointShadowRepo.ts";
import {
  isLinkedWorktree,
  linkedAdminDir,
  PAUSED_OPERATION_STATES,
  REMOVAL_MARK,
  removeLinkedWorktree,
  removeWorktreeRebuildableFolders,
  undoStoppedRemoval,
  WORKTREE_REMOVE_TIMEOUT_MS,
} from "./vcs/worktreeRemoval.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import { makeProcessUseProbe } from "./workspace/processUse.ts";
import { withWorkspaceLease } from "./workspace/workspaceLease.ts";
import { isFilesystemRoot, managedWorktreesDirectories } from "./worktreesDirectory.ts";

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

class WorktreeLstatError extends Schema.TaggedError<WorktreeLstatError>()("WorktreeLstatError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Could not read a worktree entry's timestamps.";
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
const HOUR_MS = 3_600_000;
// A pass deletes at most this many subagent chats, so the first one on a large backlog stays short.
const SUBAGENT_CHATS_PER_PASS = 2_000;
const SUBAGENT_CHAT_PAGE = 500;
// A purge that has not settled by then is competing with real work, so the pass ends.
const SUBAGENT_PURGE_TIMEOUT_MS = 60_000;
// Sweeps that deletions themselves request must not each delete another batch.
const SUBAGENT_PRUNE_INTERVAL_MS = 50 * 60 * 1_000;
// Sleeping this many times the work (dispatch plus the wait for its purge) holds a pass at 25% duty.
const SUBAGENT_PRUNE_SLEEP_FACTOR = 3;
const formatNames = (names: Iterable<string>) => new Intl.ListFormat("en").format(names);
const formatDays = (count: number | null) => (count === 1 ? "1 day" : `${count} days`);
const formatHours = (count: number) => (count === 1 ? "1 hour" : `${count} hours`);
// Give settle scripts time to open terminals that protect the worktree.
const SETTLE_SCRIPT_GRACE_MS = 60_000;
// Worktree creation can precede its thread row, including review-guide checkouts.
const ORPHAN_WORKTREE_GRACE_MS = 60 * 60 * 1_000;
// Bounds each checkpoint ref query's command line.
const CHECKPOINT_PREFIXES_PER_QUERY = 64;
// About 1 MB of ref names per listing. Deleting a packed ref rewrites the whole packed-refs
// file, so larger pages mean fewer rewrites.
const CHECKPOINT_REFS_PER_PAGE = 10_000;
const CHECKPOINT_REF_FORMAT = "--format=%(refname)%00%(objectname)%00%(symref)";
const CHECKPOINT_HOLD_PREFIX = "refs/t3-hold";
const CHECKPOINT_SYMREF_HOLD_PREFIX = "refs/t3-hold-sym";
interface HeldCheckpointRef {
  readonly holdRef: string;
  readonly threadId: string;
  readonly ref: string;
  readonly oid: string;
  readonly symref: string;
}
const BRANCH_LIST_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const REPORT_ENTRY_LIMIT = 200;
/** A deletions sweep examines only deleted threads' worktrees; a full sweep applies every rule. */
type SweepScope = "full" | "deletions";
const WORKTREE_BYTES_ENTRY_LIMIT = 2_000_000;
// Below this the space is not worth a reinstall. Packages that pnpm clones or hard links from its
// store measure near zero, so those installs stay.
const REBUILDABLE_MIN_BYTES = 50 * 1024 * 1024;
// https://bford.info/cachedir/: how Cargo, uv and others mark a folder they can fill again.
const CACHE_TAG_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";
const CACHE_TAG_MAX_BYTES = 4096n;
const isGitCommandError = Schema.is(GitCommandError);
const errorCode = (error: PlatformError.PlatformError) =>
  error.cause instanceof Error && "code" in error.cause ? error.cause.code : undefined;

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

const worktreeCleanupEnabled = (rules: WorktreeCleanupRules) =>
  rules.worktreeAfterDays !== null ||
  rules.worktreeSettledAfterDays !== null ||
  rules.worktreeSubagentSettledAfterHours !== null ||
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
    thread.archivedAt !== null ||
    thread.settledOverride === "settled"
  )
    return false;
  const stoppedAtMs = DateTime.toEpochMillis(
    thread.latestRunCompletedAt ?? thread.latestRunRequestedAt ?? thread.updatedAt,
  );
  const recovery = thread.limitRecovery;
  // A refused continuation's armed retry stands in for a missing or expired reset.
  const resetAt = usageLimitNoticeResetAt({
    runId: thread.latestRunId,
    resetAt: thread.usageLimitResetAt,
    stoppedAtMs,
    recovery,
    snoozedUntilMs: thread.snoozedUntil ? DateTime.toEpochMillis(thread.snoozedUntil) : null,
    nowMs: now,
  });
  if (!resetAt) return false;
  const resetMs = Date.parse(resetAt);
  if (recovery?.runId === thread.latestRunId && recovery.resetAt === resetAt)
    // An auto-resume holds until its continuation replaces the failed run.
    return recovery.autoResume || (recovery.snooze === true && resetMs > now);
  // The recovery worker arms this failure on a later tick; hold it until then.
  // Like the worker, skip a reset that had already passed when the run ended
  // or that is too overdue to arm.
  if (!Number.isFinite(resetMs) || resetMs <= stoppedAtMs || now - resetMs > MAX_OVERDUE_ARM_MS)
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
  const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const gitManager = yield* GitManager.GitManager;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const reconcileBranch = yield* WorktreeBranchSync.makeReconcile;
  const terminals = yield* TerminalManager.TerminalManager;
  const pendingSettleScripts = yield* PendingSettleScripts.PendingSettleScripts;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const processUse = yield* makeProcessUseProbe.pipe(
    Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
  );
  const taskFolders = yield* TaskFolders.TaskFolders;
  const orphanSizes = new Map<string, number | null>();

  const platform = yield* HostProcess.Platform;
  const isWindows = platform === "win32";
  // Node's callback realpath lstats every ancestor on each call; on Linux the native one does
  // a single lookup. Other platforms keep the adapter, whose case handling the walk relies on.
  const canonicalDirectory = (target: string) =>
    platform === "linux"
      ? Effect.tryPromise({
          try: () => NodeFSP.realpath(target),
          catch: (cause) => new WorktreeDirectoryReadError({ cause }),
        }).pipe(Effect.catch(() => fs.realPath(target)))
      : fs.realPath(target);
  const pathKey = (target: string) => {
    const resolved = path.resolve(target);
    return isWindows ? resolved.toLowerCase() : resolved;
  };
  const insideKey = (rootKey: string, targetKey: string) =>
    targetKey.length > rootKey.length &&
    targetKey.startsWith(rootKey) &&
    (rootKey.endsWith(path.sep) || targetKey[rootKey.length] === path.sep);
  const inside = (root: string, target: string) => insideKey(pathKey(root), pathKey(target));
  // Reads the terminal manager's live metadata: an orphan worktree keeps while
  // a terminal is starting or running in it or with its cwd inside it.
  const hasOpenTerminal = Effect.fnUntraced(function* (worktreePath: string) {
    for (const terminal of yield* terminals.listMetadata) {
      if (terminal.status !== "starting" && terminal.status !== "running") continue;
      const cwd = path.resolve(terminal.cwd);
      if (
        (terminal.worktreePath !== null &&
          pathKey(terminal.worktreePath) === pathKey(worktreePath)) ||
        pathKey(cwd) === pathKey(worktreePath) ||
        inside(worktreePath, cwd)
      ) {
        return true;
      }
    }
    return false;
  });

  // Most stored worktree paths are long gone, and off Windows realPath lstats every ancestor
  // before it fails, so one lookup settles those first. Untraced: it runs for every thread.
  const realPathIfPresent = Effect.fnUntraced(function* (target: string) {
    if (!(yield* fs.exists(target).pipe(Effect.orElseSucceed(() => true)))) return null;
    return yield* fs.realPath(target).pipe(Effect.orElseSucceed(() => target));
  });
  // pnpm imports packages by clone or reflink when its store shares a device
  // with the worktree. Those files have one link but share blocks with the
  // store, so removing them frees almost nothing. A store on another device
  // forces real copies, which still count.
  const sharedPnpmVirtualStore = Effect.fnUntraced(
    function* (root: string) {
      const nodeModules = path.join(root, "node_modules");
      const text = yield* fs.readFileString(path.join(nodeModules, ".modules.yaml"));
      const { parse: parseYaml } = yield* Effect.promise(() => import("yaml"));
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

  const measureWorktree = Effect.fn("storageCleanup.measureWorktree")(
    function* (
      worktreePath: string,
      inspectRepositories: boolean | "plain-folder" = false,
      /** Relative paths of checkouts inspected and measured on their own; the walk skips them. */
      nestedCheckouts: ReadonlySet<string> = new Set(),
      /** Measure only these folders inside the worktree. They must not hold any repository. */
      folders?: ReadonlyArray<string>,
    ) {
      const root = yield* fs.realPath(worktreePath);
      const skipped = yield* sharedPnpmVirtualStore(root);
      // Cleanup re-walks a worktree it kept on every sweep, so traces need to say which check kept it.
      const incomplete = (cause: string) =>
        Effect.as(Effect.annotateCurrentSpan({ "storage_cleanup.keep_cause": cause }), {
          bytes: null,
          reason: "worktree could not be fully inspected",
        });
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
        if (submodules.stdoutTruncated || submodules.stderrTruncated)
          return yield* incomplete("submodule_list_truncated");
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
      // A bare-repository layout committed by the checkout (a test fixture) is its tracked content.
      // Asked from the parent: Git run inside the folder would open it as the repository.
      const isTrackedBareFixture = Effect.fn("storageCleanup.isTrackedBareFixture")(
        function* (directory: string, names: ReadonlyArray<string>) {
          if (inspectRepositories !== true) return false;
          if (names.some((name) => name.toLowerCase() === ".git")) return false;
          const markers = names.filter((name) =>
            ["head", "objects", "refs"].includes(name.toLowerCase()),
          );
          const folder = path.basename(directory);
          const result = yield* git.execute({
            operation: "StorageCleanup.trackedBareFixture",
            cwd: path.dirname(directory),
            args: [
              "--literal-pathspecs",
              "ls-files",
              "-z",
              "--",
              ...markers.map((marker) => `${folder}/${marker}`),
            ],
            maxOutputBytes: 64 * 1024,
          });
          const tracked = result.stdout.split("\0").filter(Boolean);
          // Without exclude rules this lists ignored files too: a local ref or object Git status hides.
          const untracked = yield* git.execute({
            operation: "StorageCleanup.trackedBareFixture",
            cwd: path.dirname(directory),
            args: ["--literal-pathspecs", "ls-files", "-z", "--others", "--", folder],
            maxOutputBytes: 1024,
          });
          if (untracked.stdout.length > 0) return false;
          return markers.every((marker) =>
            tracked.some(
              (file) => file === `${folder}/${marker}` || file.startsWith(`${folder}/${marker}/`),
            ),
          );
        },
        Effect.orElseSucceed(() => false),
      );
      const pending = [...(folders ?? [root])];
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
      // Untraced: this runs once per entry, and a worktree can hold millions.
      const inspect = Effect.fnUntraced(function* (target: string) {
        const empty = { target, bytes: 0, names: [], children: [], directoriesOnly: false };
        const inStore = skipped !== null && (target === skipped || inside(skipped, target));
        if (inStore && !inspectRepositories) return empty;
        const stat = yield* fs.lstat(target);
        if (stat.type === "SymbolicLink") return empty;
        if (stat.type === "Directory") {
          // Only directories are walked further, so only they need the symlinked-parent check.
          if ((yield* canonicalDirectory(target)) !== target) return null;
          if (!inStore && !bytesExceeded) {
            const names = yield* fs.readDirectory(target);
            return { target, bytes: 0, names, children: names, directoriesOnly: false };
          }
          // Excluded from reclaimed bytes; only walk its directories for nested-repo safety.
          return yield* readDirectoriesOnly(target);
        }
        if (bytesExceeded || stat.type !== "File") return empty;
        return { ...empty, bytes: reclaimableFileBytes(stat) };
      });
      // Inspections that look for nested repositories stop at the first one, so they take eight paths at a time.
      const batchSize = inspectRepositories ? 8 : 128;
      while (pending.length > 0) {
        const targets = pending.splice(-batchSize);
        const inspected: Array<Effect.Success<ReturnType<typeof inspect>>> = [];
        const queue = targets.entries();
        // A few workers share the batch, so one slow path does not idle the rest or fork per path.
        const worker = Effect.gen(function* () {
          for (const [index, target] of queue) inspected[index] = yield* inspect(target);
        });
        yield* Effect.all(
          Array.from({ length: Math.min(8, targets.length) }, () => worker),
          {
            concurrency: "unbounded",
            discard: true,
          },
        );
        for (const result of inspected) {
          if (result === null) return yield* incomplete("symlinked_directory");
          if (inspectRepositories && isNestedRepository(result.target, result.names)) {
            const names = yield* Effect.filter(result.names, (name) =>
              folders === undefined && name.toLowerCase() === ".git"
                ? Effect.map(isDanglingGitfile(result.target, name), (dangling) => !dangling)
                : Effect.succeed(true),
            );
            if (
              isNestedRepository(result.target, names) &&
              !(yield* isTrackedBareFixture(result.target, names))
            ) {
              yield* Effect.annotateCurrentSpan({
                "storage_cleanup.keep_cause": "nested_repository",
                "storage_cleanup.nested_repository": path.relative(root, result.target),
              });
              return { bytes: null, reason: "contains a nested Git repository" };
            }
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
            if (directories > WORKTREE_BYTES_ENTRY_LIMIT)
              return yield* incomplete("directory_limit");
          }
          for (const name of children) {
            const child = path.join(result.target, name);
            if (!inside(root, child)) return yield* incomplete("outside_worktree");
            if (ownCheckouts.size === 0 || !ownCheckouts.has(pathKey(child))) pending.push(child);
          }
        }
      }
      return { bytes: bytesExceeded ? null : bytes, reason: null };
    },
    // No time limit: the entry cap bounds the walk, and a removal that timed out would
    // repeat the whole walk on every sweep without ever deleting the worktree.
    Effect.catch(() =>
      Effect.as(Effect.annotateCurrentSpan({ "storage_cleanup.keep_cause": "error" }), {
        bytes: null,
        reason: "worktree could not be fully inspected",
      }),
    ),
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

  // Finds the first file or folder under a worktree modified after `cutoff`,
  // ignored files and node_modules included, and stops there. The walk is
  // bounded like measureWorktree, and one that cannot finish is "unknown", which
  // callers treat as recent: deleting on a guess is worse than keeping.
  const findRecentChange = Effect.fn("StorageCleanup.findRecentChange")(
    function* (worktreePath: string, cutoff: number) {
      const pending = [yield* fs.realPath(worktreePath)];
      let entries = 1;
      while (pending.length > 0) {
        const target = pending.pop()!;
        // lstat does not follow links, and a link's own timestamps say nothing
        // about the files inside. Content copied in with `rsync -a`, `tar x` or
        // `cp -p` keeps its old mtime but gets a fresh ctime, which Effect's
        // File.Info does not expose.
        const stat = yield* Effect.tryPromise({
          try: () => NodeFSP.lstat(target),
          catch: (cause) => new WorktreeLstatError({ cause }),
        });
        if (stat.isSymbolicLink()) continue;
        if (Math.max(stat.mtimeMs, stat.ctimeMs) > cutoff)
          return { status: "recent" as const, path: target };
        if (stat.isDirectory()) {
          const names = yield* fs.readDirectory(target);
          entries += names.length;
          if (entries > 2_000_000) return { status: "unknown" as const };
          for (const name of names) pending.push(path.join(target, name));
        }
      }
      return { status: "idle" as const };
    },
    Effect.timeout("30 seconds"),
    Effect.orElseSucceed(() => ({ status: "unknown" as const })),
  );

  // Large snapshots take seconds; use the reader worker instead of blocking the event loop.
  const readThreads = Effect.fn("StorageCleanup.readThreads")(function* () {
    const snapshot = yield* projections.getShellSnapshot().pipe(NodeSqliteClient.readOnly);
    const projects = yield* projectStore.listShells();
    return { projects, threads: [...snapshot.threads, ...snapshot.archivedThreads] };
  });

  const containsProjectRoot = Effect.fn("StorageCleanup.containsProjectRoot")(function* (
    worktreePaths: ReadonlyArray<string>,
    projects: ReadonlyArray<{ readonly workspaceRoot: string }>,
    cachedRealPaths?: Map<string, string>,
  ) {
    const worktreeKeys = worktreePaths.map(pathKey);
    const contains = (projectPath: string) => {
      const projectKey = pathKey(projectPath);
      return worktreeKeys.some(
        (worktreeKey) => projectKey === worktreeKey || insideKey(worktreeKey, projectKey),
      );
    };
    for (const project of projects) {
      const projectPath = path.resolve(project.workspaceRoot);
      if (contains(projectPath)) return true;
      // Touching a WSL share from Windows goes through WSL, and opens its install prompt once WSL is removed.
      if (isWslSharePath(project.workspaceRoot)) continue;
      let realPath = cachedRealPaths?.get(projectPath);
      if (realPath === undefined) {
        realPath = yield* fs.realPath(projectPath).pipe(Effect.orElseSucceed(() => projectPath));
        cachedRealPaths?.set(projectPath, realPath);
      }
      if (contains(realPath)) return true;
    }
    return false;
  });

  /** Every path a thread, even a deleted or archived one, has recorded as its worktree. */
  const readReferencedWorktrees = Effect.fn("StorageCleanup.readReferencedWorktrees")(function* () {
    // Matches orchestration_v2_projection_threads_worktree_path_idx (migration 089).
    const rows = yield* sql<{ worktreePath: string }>`
      SELECT DISTINCT
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END
          AS "worktreePath"
      FROM orchestration_v2_projection_threads
      WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END
        IS NOT NULL
    `.pipe(NodeSqliteClient.readOnly);
    const referenced = new Set<string>();
    yield* Effect.forEach(
      rows,
      Effect.fnUntraced(function* (row) {
        const resolved = path.resolve(row.worktreePath);
        referenced.add(pathKey(resolved));
        if (isWslSharePath(row.worktreePath)) return;
        const realPath = yield* realPathIfPresent(resolved);
        if (realPath !== null) referenced.add(pathKey(realPath));
      }),
      { concurrency: 8, discard: true },
    );
    return referenced;
  });

  const reportOrphanWorktrees = Effect.fn("StorageCleanup.reportOrphanWorktrees")(function* (
    roots: ReadonlyArray<string>,
    projects: ReadonlyArray<{ readonly workspaceRoot: string }>,
    serverSettings: ServerSettings,
    entries: StorageCleanupReportEntry[],
    scratchRoot: string | null,
    trigger: StorageCleanupReport["trigger"],
  ) {
    const orphanAfterDays = serverSettings.storageCleanup.orphanWorktreeAfterDays;
    const orphanRules = resolveWorktreeCleanup(serverSettings, null);
    const referenced = yield* readReferencedWorktrees();
    const referencedAncestors = new Set<string>();
    const scannedRoots = scratchRoot === null ? roots : [...roots, scratchRoot];
    for (let ancestor of referenced) {
      while (scannedRoots.some((root) => inside(root, ancestor))) {
        ancestor = pathKey(path.dirname(ancestor));
        referencedAncestors.add(ancestor);
      }
    }
    const resolvedProjects = yield* Effect.forEach(
      yield* Effect.filter(
        projects.filter((project) => !isWslSharePath(project.workspaceRoot)),
        (project) =>
          fs.exists(path.resolve(project.workspaceRoot)).pipe(Effect.orElseSucceed(() => true)),
      ),
      (project) => {
        const resolved = path.resolve(project.workspaceRoot);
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
        // Hidden folders hold caches and tool state, never a thread's worktree.
        if (name.startsWith(".")) continue;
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
    const isBareRepository = Effect.fnUntraced(function* (directory: string) {
      const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
      const markers = new Set(names.map((name) => name.toLowerCase()));
      return markers.has("head") && markers.has("objects") && markers.has("refs");
    });
    const now = yield* Clock.currentTimeMillis;
    const reported = new Map<string, { path: string; reason: string; linked: boolean }>();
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
        const hasGitEntry = yield* fs.exists(gitPath);
        // A gitfile whose admin folder was pruned cannot be verified by Git, so keep it listed only.
        const unregistered = hasGitEntry && (yield* isDanglingGitfile(worktreePath, ".git"));
        const linked = hasGitEntry && !unregistered && (yield* isLinkedWorktree(worktreePath));
        reported.set(key, {
          path: worktreePath,
          linked,
          reason: linked
            ? "No thread uses this worktree"
            : unregistered
              ? "No thread uses this worktree, and Git no longer tracks it"
              : scratch
                ? "No thread uses this folder"
                : "No thread uses this folder, and it isn't a git worktree",
        });
      },
      Effect.orElseSucceed(() => undefined),
    );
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
    const hasHiddenSegment = (root: string, target: string) =>
      path
        .relative(pathKey(root), pathKey(target))
        .split(path.sep)
        .some((segment) => segment.startsWith("."));
    // Linked worktrees can sit deeper inside a plain folder, like <repository>/replay/<n>. Ask
    // the projects' Git for them rather than walking folders that may hold large non-git trees.
    const steps: Array<
      { readonly target: string } | { readonly folder: string; readonly managedRoot: string }
    > = [];
    const plainFolders: string[] = [];
    for (const root of roots) {
      // Worktrees can be <root>/<repository>/<branch> or explicitly <root>/<name>.
      for (const projectDirectory of yield* directories(root, root)) {
        yield* Effect.gen(function* () {
          if (referenced.has(pathKey(projectDirectory))) return;
          const gitPath = path.join(projectDirectory, ".git");
          if (yield* fs.exists(gitPath)) {
            if (yield* isLinkedWorktree(projectDirectory)) steps.push({ target: projectDirectory });
            return;
          }
          // Do not descend into a bare repository's objects/refs directories.
          if (yield* isBareRepository(projectDirectory)) return;
          for (const folder of yield* directories(projectDirectory, root)) {
            if (yield* isBareRepository(folder)) continue;
            if (yield* fs.exists(path.join(folder, ".git"))) {
              steps.push({ target: folder });
              continue;
            }
            plainFolders.push(folder);
            steps.push({ folder, managedRoot: root });
          }
        }).pipe(Effect.orElseSucceed(() => undefined));
      }
    }
    // Only registrations inside a plain folder can matter, so Git probes just those.
    let registered: ReadonlyArray<string> = [];
    if (plainFolders.length > 0) {
      const gitRoots = new Map<string, string>();
      for (const { realPath } of resolvedProjects) {
        const gitRoot = yield* gitRepositoryRoot(realPath);
        if (gitRoot === null) continue;
        const key = pathKey(gitRoot);
        if (!gitRoots.has(key)) gitRoots.set(key, realPath);
      }
      const inPlainFolder = (worktree: string) =>
        plainFolders.some((folder) => inside(folder, worktree));
      registered = (yield* Effect.forEach(gitRoots.values(), (root) =>
        git.listWorktreePaths(root, inPlainFolder).pipe(Effect.orElseSucceed((): string[] => [])),
      )).flat();
    }
    for (const step of steps) {
      if ("target" in step) {
        yield* report(step.target);
        continue;
      }
      // Locked registrations outlive their directory, whose path may since hold something else.
      const nested = yield* Effect.filter(
        registered.filter(
          (worktree) =>
            inside(step.folder, worktree) &&
            !inProject(worktree, step.managedRoot) &&
            !hasHiddenSegment(step.managedRoot, worktree),
        ),
        (worktree) =>
          Effect.gen(function* () {
            if (pathKey(yield* fs.realPath(worktree)) !== pathKey(worktree)) return false;
            return yield* isLinkedWorktree(worktree);
          }).pipe(Effect.orElseSucceed(() => false)),
      );
      for (const target of nested.length > 0 ? nested : [step.folder]) yield* report(target);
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
    for (const [key, { linked, ...found }] of reported) {
      const bytes = orphanSizes.get(key) ?? null;
      const orphan: StorageCleanupReportEntry = {
        ...found,
        kind: "worktree",
        outcome: "kept",
        projectPath: null,
        threadId: null,
        threadTitle: null,
        bytes,
        files: null,
      };
      // Only linked worktrees are removed; plain or unverified folders stay listed only.
      if (!linked || orphanAfterDays === null) {
        entries.push(orphan);
        continue;
      }
      const result = yield* removeOrphanWorktree(
        found.path,
        orphanRules,
        orphanAfterDays,
        now,
        orphan,
      ).pipe(
        Effect.catch((error) =>
          Effect.succeed({ outcome: "failed" as const, reason: cleanupFailureReason(error) }),
        ),
      );
      if (result.outcome === "failed")
        yield* Effect.logWarning("storage cleanup failed for orphan worktree", {
          path: found.path,
          reason: result.reason,
        });
      entries.push({
        ...orphan,
        outcome: result.outcome,
        reason:
          result.outcome === "kept" ? `${orphan.reason}, but ${result.reason}` : result.reason,
        bytes: result.outcome === "failed" ? null : bytes,
      });
    }
    for (const key of orphanSizes.keys()) {
      if (!reported.has(key)) orphanSizes.delete(key);
    }
  });

  // Reftable repositories store a single stopped pick or revert as a ref, with no file.
  const pausedOperationRef = Effect.fn("StorageCleanup.pausedOperationRef")(function* (
    cwd: string,
    repositoryArgs: ReadonlyArray<string> = [],
  ) {
    for (const ref of ["CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
      const result = yield* git.execute({
        operation: "StorageCleanup.pausedOperationRef",
        cwd,
        args: [...repositoryArgs, "show-ref", "--exists", ref],
        allowNonZeroExit: true,
      });
      // Exit code 2 means the ref is missing. Keep the worktree on any other failure.
      if (result.exitCode !== 2) return true;
    }
    return false;
  });

  // Use two small Git reads: statusDetailsLocal also diffs and counts for every worktree.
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
    const paths = yield* read([
      "rev-parse",
      "--git-path",
      "index",
      "--git-path",
      "reftable",
      ...PAUSED_OPERATION_STATES.flatMap((name) => ["--git-path", name]),
    ]);
    if (paths === null) return true;
    const [index, reftable, ...states] = paths.stdout.trimEnd().split(/\r?\n/);
    if (!index || !reftable || states.length !== PAUSED_OPERATION_STATES.length) return true;
    if (yield* fs.exists(`${path.resolve(cwd, index)}.lock`))
      return yield* failure(
        "Git index is locked. Status will resume when the index lock is removed.",
      );
    for (const state of states) {
      if (yield* fs.exists(path.resolve(cwd, state))) return true;
    }
    if ((yield* fs.exists(path.resolve(cwd, reftable))) && (yield* pausedOperationRef(cwd)))
      return true;
    // Detached HEAD exits 1; full refs avoid shortening when a tag shares the branch name.
    const head = yield* read(["symbolic-ref", "--quiet", "HEAD"], 1);
    if (head === null) return true;
    // Removal keeps branches but drops a detached HEAD, so only commits held elsewhere are safe.
    if (head.exitCode !== 0) {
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
    const ref = trimAsciiWhitespace(head.stdout);
    // A deleted branch ref leaves HEAD unborn: nothing can resolve its commit.
    const born = yield* read(["rev-parse", "--verify", "--quiet", ref], 1);
    if (born === null) return true;
    if (born.exitCode !== 0) return "unborn";
    const name = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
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

  type Gitlink = { readonly repository: string; readonly file: string };

  // Git status and non-forced worktree removal both skip assume-unchanged and skip-worktree files.
  const hiddenTrackedChange = Effect.fn("StorageCleanup.hiddenTrackedChange")(function* (
    cwd: string,
    gitlinks?: Gitlink[],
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
    let overflow: string | null = null;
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
            if (match === null) return;
            if (match[2] === "160000") {
              if (!gitlinks) return;
              const file = match[4]!;
              if (gitlinks.length >= 10_000) overflow = "submodule inspection exceeded the limit";
              else
                gitlinks.push({
                  repository: cwd,
                  file: file.startsWith('"') ? unquoteGitPatchPath(file) : file,
                });
              return;
            }
            if (!hiddenTag.test(match[1]!)) return;
            if (flagged.length < 10_000)
              flagged.push({ mode: match[2]!, id: match[3]!, file: match[4]! });
            else overflow = "hidden tracked files exceed the inspection limit";
          }),
      },
    });
    if (overflow !== null) return overflow;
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
    /** Paths of checkouts inspected on their own; a gitlink there may differ only on disk. */
    nestedCheckouts: ReadonlySet<string> = new Set(),
    /** Reuse the streamed index listing when submodule inspection follows. */
    gitlinks?: Gitlink[],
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
          : "--untracked-files=normal",
      ],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
    });
    if (status.stdoutTruncated) return "local changes exceed the inspection limit";
    const records = status.stdout.split("\0").filter(Boolean);
    let count = 0;
    for (let i = 0; i < records.length; i++) {
      const record = records[i]!;
      if (record[0] === " " && nestedCheckouts.has(record.slice(3))) continue;
      count++;
      if (/^[RC]|^.[RC]/.test(record)) i++;
    }
    if (count > 0) return `has uncommitted changes (${count} ${count === 1 ? "file" : "files"})`;
    const hidden = yield* hiddenTrackedChange(
      cwd,
      rules.worktreeKeepWhen === "tracked-changes" ? undefined : gitlinks,
    );
    if (hidden !== null) return hidden;
    if (rules.worktreeKeepWhen !== "any-local-files") return null;
    const file = yield* Effect.scoped(
      Effect.gen(function* () {
        const found = yield* Deferred.make<string | null, GitCommandError>();
        const fiber = yield* git
          .execute({
            operation: "StorageCleanup.ignoredFiles",
            cwd,
            args: [
              "-c",
              "core.quotePath=false",
              "ls-files",
              "--others",
              "--ignored",
              "--exclude-standard",
              "--directory",
            ],
            maxOutputBytes: 64 * 1024,
            appendTruncationMarker: true,
            keepLineCallbacksAfterTruncation: true,
            progress: {
              onStdoutLine: (line) => {
                const entry = line.startsWith('"') ? unquoteGitPatchPath(line) : line;
                return entry === "" || /(^|\/)node_modules\/$/.test(entry)
                  ? Effect.void
                  : Deferred.succeed(found, entry).pipe(Effect.asVoid);
              },
            },
          })
          .pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit)
                ? Deferred.succeed(found, null)
                : Deferred.failCause(found, exit.cause),
            ),
            Effect.forkScoped,
          );
        const firstIgnored = yield* Deferred.await(found);
        yield* Fiber.interrupt(fiber);
        return firstIgnored;
      }),
    );
    return file === null ? null : `has ignored files (${file})`;
  });

  // Ignored `node_modules`, and ignored folders their own tool tagged as a cache. Any other may be
  // handmade. Git lists only folders that track nothing, never a symlink or a repository. HEAD
  // counts as tracked too: after `git rm --cached`, an edit to the file exists only on disk.
  // Folders are grouped by what has to go together.
  const rebuildableFolders = Effect.fn("StorageCleanup.rebuildableFolders")(function* (
    root: string,
    rules: WorktreeCleanupRules,
  ) {
    // Bound to this folder, so `core.worktree` can't make Git answer for another one.
    const env = { GIT_DIR: path.join(root, ".git"), GIT_WORK_TREE: root };
    const ignored = yield* git.execute({
      operation: "StorageCleanup.rebuildableFolders",
      cwd: root,
      args: [
        "-c",
        "core.quotePath=true",
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
        "--with-tree=HEAD",
      ],
      env,
      maxOutputBytes: 16 * 1024 * 1024,
      appendTruncationMarker: true,
    });
    if (ignored.stdoutTruncated) return [];
    // By the path Git is asked about below.
    const packages = new Map<string, string>();
    const caches = new Map<string, string>();
    for (const line of ignored.stdout.split("\n")) {
      const entry = line.startsWith('"') ? unquoteGitPatchPath(line) : line;
      // A name that is not valid UTF-8 decodes to text that is not the path on disk.
      if (!entry.endsWith("/") || entry.includes("\uFFFD")) continue;
      const name = entry.slice(0, -1);
      const folder = path.join(root, name);
      // Windows Git lists a junction as a folder, and its target can be anywhere.
      const real = yield* canonicalDirectory(folder).pipe(Effect.orElseSucceed(() => null));
      if (real !== folder) continue;
      if (path.basename(folder) === "node_modules") {
        packages.set(name, folder);
        continue;
      }
      // This rule promises to keep every ignored file outside node_modules.
      if (rules.worktreeKeepWhen === "any-local-files") continue;
      const tagged = yield* Effect.gen(function* () {
        const tag = path.join(folder, "CACHEDIR.TAG");
        const { type, size } = yield* fs.lstat(tag);
        if (type !== "File" || size > CACHE_TAG_MAX_BYTES) return false;
        const start = (yield* fs.readFile(tag)).subarray(0, CACHE_TAG_SIGNATURE.length);
        return Buffer.from(start).toString("latin1") === CACHE_TAG_SIGNATURE;
      }).pipe(Effect.orElseSucceed(() => false));
      if (tagged) caches.set(name, folder);
    }
    const found = [...packages.keys(), ...caches.keys()];
    if (found.length === 0) return [];
    // Git also lists a folder its rules keep when everything inside happens to be ignored, such as
    // a lone .env. Only a rule for the folder itself says that all of it can go.
    const checked = yield* git.execute({
      operation: "StorageCleanup.ignoredFolders",
      cwd: root,
      args: ["check-ignore", "-z", "--stdin"],
      env,
      stdin: found.map((name) => `${name}\0`).join(""),
      allowNonZeroExit: true,
      maxOutputBytes: 16 * 1024 * 1024,
    });
    const names = checked.stdout.split("\0");
    const installed = names.flatMap((name) => packages.get(name) ?? []);
    const cached = names.flatMap((name) => (caches.has(name) ? [[caches.get(name)!]] : []));
    return installed.length === 0 ? cached : [installed, ...cached];
  });

  // A delete that was cut short left its rest here (see `removeRebuildableFolders`).
  const holdsCutDelete = (folder: string) =>
    fs.readDirectory(folder).pipe(
      Effect.map((names) => names.some((name) => name.startsWith(".removing-"))),
      Effect.orElseSucceed(() => true),
    );
  // Remembers folders that had to stay, so the hourly sweep does not walk them again until the
  // thread is used. A manual run always looks.
  const keptRebuildable = new Map<string, string>();
  /** The rebuildable folders worth deleting, and the space they free as far as it was measured. */
  const measureRebuildable = Effect.fn("StorageCleanup.measureRebuildable")(function* (
    root: string,
    rules: WorktreeCleanupRules,
    activityAt: number,
    trigger: StorageCleanupReport["trigger"],
  ) {
    const chosen = { folders: new Array<string>(), bytes: 0 };
    for (const group of yield* rebuildableFolders(root, rules)) {
      const modified = yield* Effect.forEach(group, (folder) =>
        Effect.map(
          fs.stat(folder),
          ({ mtime }) => `${folder}:${Option.getOrNull(mtime)?.getTime()}`,
        ),
      );
      const fingerprint = [activityAt, ...modified].join("\0");
      if (trigger === "automatic" && keptRebuildable.get(group[0]!) === fingerprint) continue;
      const { bytes, reason } = yield* measureWorktree(root, "plain-folder", undefined, group);
      const worthIt =
        bytes === null ||
        bytes >= REBUILDABLE_MIN_BYTES ||
        (yield* Effect.filter(group, holdsCutDelete)).length > 0;
      if (!worthIt || reason !== null) {
        keptRebuildable.set(group[0]!, fingerprint);
        continue;
      }
      chosen.folders.push(...group);
      chosen.bytes += bytes ?? 0;
    }
    return chosen;
  });

  // The only trace in the thread of why its packages are gone: setup runs again for a recreated
  // worktree, but not here, where it could overwrite the local files the worktree was kept for.
  const noteFreed = Effect.fn("StorageCleanup.noteFreed")(
    function* (thread: OrchestrationV2ThreadShell, names: Iterable<string>) {
      const runId = thread.latestRunId;
      if (runId === null) return;
      const threadId = thread.id;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId }),
            type: "turn-item.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: {
              id: ids.derive.runSignalTurnItem({ runId, signal: "storage-cleanup" }),
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              // EventSink allocates the real position, after the run's existing items.
              ordinal: 0,
              status: "completed",
              title: "Worktree cleaned up",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              level: "info",
              message: `Cleanup deleted ${formatNames(names)} to save space. Reinstall or rebuild to continue. Your local changes were kept.`,
            },
          },
        ],
      });
    },
    Effect.catch((error) =>
      Effect.logWarning("storage cleanup could not note deleted packages in the thread", { error }),
    ),
  );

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
          for (const state of PAUSED_OPERATION_STATES) {
            if (yield* fs.exists(path.join(directory, state)))
              return { force: false, reason: "submodule has a git operation in progress" };
          }
          if (
            (yield* fs.exists(path.join(directory, "reftable"))) &&
            (yield* pausedOperationRef(cwd, ["--git-dir", directory, "--work-tree", cwd]))
          )
            return { force: false, reason: "submodule has a git operation in progress" };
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

  const isRegisteredWorktree = Effect.fnUntraced(
    function* (worktreePath: string, adminDir: string) {
      const raw = (yield* fs.readFileString(path.join(adminDir, "gitdir"))).trim();
      if (raw === "") return false;
      const registeredDir = path.dirname(path.resolve(adminDir, raw));
      return (
        pathKey(yield* fs.realPath(registeredDir)) === pathKey(yield* fs.realPath(worktreePath))
      );
    },
    Effect.orElseSucceed(() => false),
  );

  /** Removes a worktree whose checks passed. Returns why it was kept instead, or null once removed. */
  const removeCheckedWorktree = Effect.fn("StorageCleanup.removeCheckedWorktree")(function* (
    worktreePath: string,
    repository: string,
    rules: WorktreeCleanupRules,
    entry: StorageCleanupReportEntry,
    gitlinks: Gitlink[],
    options: {
      readonly beforeRemove?: Effect.Effect<string | null>;
      /** Saves the head for a thread that can resume here, on the branch it names. */
      readonly keepHeadOf?: string | null;
    } = {},
  ) {
    const { beforeRemove, keepHeadOf } = options;
    if (beforeRemove !== undefined) {
      const guardReason = yield* beforeRemove;
      if (guardReason !== null) return guardReason;
    }
    const submodules = yield* submoduleRemoval(worktreePath, rules, gitlinks);
    if (submodules.reason !== null) return submodules.reason;
    if (submodules.force) {
      const changes = yield* localChangesReason(worktreePath, rules);
      if (changes !== null) return changes;
    }
    const adminDir = yield* worktreeAdminDir(worktreePath);
    if (!(yield* isRegisteredWorktree(worktreePath, adminDir)))
      return "Git no longer tracks this worktree";
    if (beforeRemove !== undefined) {
      const guardReason = yield* beforeRemove;
      if (guardReason !== null) return guardReason;
    }
    const removal = removeLinkedWorktree({
      operation: "StorageCleanup.cleanupGit",
      cwd: repository,
      worktreePath,
      // Git requires force for submodules; recursive checks above cannot make removal atomic.
      force: submodules.force,
      allowUntracked: rules.worktreeKeepWhen === "tracked-changes",
      execute: git.execute,
      run: cleanupGit,
    }).pipe(Effect.tapError(() => noteLeftover(adminDir, entry)));
    yield* keepHeadOf === undefined
      ? removal
      : git.removeKeepingHead({ path: worktreePath, branch: keepHeadOf }, removal);
    return null;
  });

  const directoryIdentity = Effect.fnUntraced(
    function* (target: string) {
      const stat = yield* Effect.tryPromise({
        try: () => NodeFSP.lstat(target),
        catch: (cause) => new WorktreeLstatError({ cause }),
      });
      if (!stat.isDirectory()) return null;
      if (pathKey(yield* fs.realPath(target)) !== pathKey(target)) return null;
      return { dev: stat.dev, ino: stat.ino };
    },
    Effect.orElseSucceed(() => null),
  );

  /**
   * Removes a linked git worktree no thread uses once nothing in it has changed
   * for `afterDays`. A kept result says why in words that follow "but". The branch
   * stays in its repository, so commits on it survive the removal.
   */
  const removeOrphanWorktree = Effect.fn("StorageCleanup.removeOrphanWorktree")(function* (
    worktreePath: string,
    rules: WorktreeCleanupRules,
    afterDays: number,
    now: number,
    entry: StorageCleanupReportEntry,
  ) {
    const keep = (reason: string) => ({ outcome: "kept" as const, reason });
    return yield* Effect.gen(function* () {
      const initialIdentity = yield* directoryIdentity(worktreePath);
      if (initialIdentity === null) return keep("its path changed before cleanup");
      if (yield* hasOpenTerminal(worktreePath)) return keep("it has an open terminal");
      // The slow walk goes first so process, terminal, and identity checks are fresh right before removal.
      const recent = yield* findRecentChange(worktreePath, now - afterDays * DAY_MS);
      if (recent.status === "recent")
        return keep(`something in it changed in the last ${afterDays} days`);
      if (recent.status === "unknown")
        return keep("its files could not all be checked for changes");
      const use = yield* processUse(worktreePath);
      if (use.status === "busy") return keep(`a running process (${use.pid}) is using it`);
      if (use.status === "unknown") return keep(use.reason);
      if (yield* hasOpenTerminal(worktreePath)) return keep("it has an open terminal");
      const gitlinks: Gitlink[] = [];
      const changes = yield* localChangesReason(worktreePath, rules, undefined, gitlinks);
      if (changes !== null) return keep(changes);
      // A detached HEAD can hold commits that no ref keeps once the checkout is gone.
      const stranded = yield* git.execute({
        operation: "StorageCleanup.orphanCommits",
        cwd: worktreePath,
        args: ["rev-list", "--max-count=1", "HEAD", "--not", "--branches", "--remotes", "--tags"],
        maxOutputBytes: 1024,
      });
      if (stranded.stdout.trim() !== "") return keep("it has commits that are not on any branch");
      const current = yield* settingsService.getSettings;
      if (
        current.storageCleanup.orphanWorktreeAfterDays !== afterDays ||
        resolveWorktreeCleanup(current, null).worktreeKeepWhen !== rules.worktreeKeepWhen
      )
        return keep("cleanup settings changed since the check");
      // Git runs from the owning repository because the worktree is about to disappear.
      const repository = yield* worktreeRepository(worktreePath);
      // A thread can claim the path mid-sweep, for example by a worktree handoff.
      const claimed = yield* readReferencedWorktrees();
      if (
        claimed.has(pathKey(worktreePath)) ||
        [...claimed].some((referenced) => inside(worktreePath, referenced))
      )
        return keep("a thread started using it during cleanup");
      // Recheck terminal and directory identity right before the first destructive step,
      // after removeCheckedWorktree finishes any slow submodule and status inspections.
      const beforeRemove = Effect.gen(function* () {
        if (yield* hasOpenTerminal(worktreePath)) return "it has an open terminal";
        const currentIdentity = yield* directoryIdentity(worktreePath);
        if (
          currentIdentity === null ||
          currentIdentity.dev !== initialIdentity.dev ||
          currentIdentity.ino !== initialIdentity.ino
        )
          return "its path changed during cleanup";
        return null;
      });
      const notRemoved = yield* removeCheckedWorktree(
        worktreePath,
        repository,
        rules,
        entry,
        gitlinks,
        { beforeRemove },
      );
      if (notRemoved !== null) return keep(notRemoved);
      yield* gitManager.invalidateStatus(repository);
      yield* Effect.logInfo("storage cleanup removed orphan worktree", { path: worktreePath });
      return {
        outcome: "removed" as const,
        reason: `No thread uses this worktree, and nothing in it changed in the last ${afterDays} days`,
      };
    }).pipe((effect) => withWorkspaceLease(worktreePath, effect));
  });

  const cleanWorktrees = Effect.fn("StorageCleanup.cleanWorktrees")(function* (
    serverSettings: ServerSettings,
    now: number,
    entries: StorageCleanupReportEntry[],
    trigger: StorageCleanupReport["trigger"],
    scope: SweepScope,
  ) {
    if (
      !anyWorktreePolicy(serverSettings, worktreeCleanupEnabled) &&
      serverSettings.storageCleanup.orphanWorktreeAfterDays === null
    )
      return { waiting: false, kept: [], examined: [] };
    let waiting = false;
    const kept: string[] = [];
    const examined: string[] = [];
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
    let cachedScheduledThreadIds: ReadonlySet<string> | undefined;
    const readScheduledThreadIds = Effect.fn("StorageCleanup.readScheduledThreadIds")(function* () {
      const scheduled = yield* sql<{ threadId: string }>`
        SELECT thread_id AS "threadId" FROM scheduled_tasks
        WHERE enabled = 1 AND thread_id IS NOT NULL
      `.pipe(NodeSqliteClient.readOnly);
      return new Set(scheduled.map((task) => task.threadId));
    });
    const scratchKeepReason = Effect.fn("StorageCleanup.scratchKeepReason")(function* (
      folder: string,
      threadIds: ReadonlyArray<string>,
      rules: WorktreeCleanupRules,
      fresh = true,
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
      const scheduledIds = fresh
        ? yield* readScheduledThreadIds()
        : (cachedScheduledThreadIds ??= yield* readScheduledThreadIds());
      if (threadIds.some((threadId) => scheduledIds.has(threadId)))
        return "thread has a scheduled task";
      return null;
    });
    const worktreePathReason = Effect.fn("StorageCleanup.worktreePathReason")(function* (
      worktreePath: string,
    ) {
      // Allow symlinked parents, never a symlinked worktree directory.
      const realPath = yield* fs.realPath(worktreePath);
      const realParent = yield* fs.realPath(path.dirname(worktreePath));
      if (realPath !== path.join(realParent, path.basename(worktreePath)))
        return "worktree is a symbolic link";
      if (!roots.some((root) => inside(root, realPath)))
        return "outside the managed worktree folder";
      const linked = yield* isLinkedWorktree(worktreePath).pipe(
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
      );
      if (!linked) return "not a linked worktree";
      return null;
    });
    // The project checkout passed the rule at `projectHead`; any other checkout's commits must
    // be on a remote or on its repository's own branch, or removing it loses them.
    const unshippedReason = Effect.fn("StorageCleanup.unshippedReason")(function* (
      taskFolder: TaskFolder,
      checkout: { readonly worktreePath: string; readonly repositoryPath: string },
      projectHead: string,
      trackedHeads: ReadonlyMap<string, string> | null,
    ) {
      const checkoutHead = (yield* git.resolveCommit({
        cwd: checkout.worktreePath,
        revision: "HEAD",
      })).commitSha;
      // A merged pull request vouches for one commit only; a later one may be pushed but unmerged.
      const checkedHead =
        checkout.worktreePath === taskFolder.projectPath
          ? projectHead
          : trackedHeads?.get(checkout.worktreePath);
      if (checkedHead !== undefined)
        return checkoutHead === checkedHead ? null : "commit changed since check";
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
        const moved =
          (yield* worktreePathReason(checkoutPath)) ??
          ((yield* branchChanged(checkoutPath, undefined, mergedHead))
            ? "repository or branch changed"
            : null);
        if (moved !== null) return { keep: moved, force: false, bytes: null };
        // Its missing files would count as local changes and keep it forever.
        const adminDir = Option.getOrNull(yield* linkedAdminDir(checkoutPath));
        if (adminDir !== null) yield* undoStoppedRemoval(checkoutPath, adminDir);
        const changes = yield* localChangesReason(checkoutPath, rules, nestedCheckouts, gitlinks);
        if (changes !== null) {
          // Read before the commits are checked, so a later one cannot pass as checked.
          const { commitSha } = yield* git.resolveCommit({ cwd: checkoutPath, revision: "HEAD" });
          // Unshipped commits mean the rule does not apply here, so its packages stay too.
          const freeableAt = (yield* unshippedReason) === null ? commitSha : null;
          return { keep: changes, force: false, bytes: null, freeableAt };
        }
        const unshipped = yield* unshippedReason;
        if (unshipped !== null) return { keep: unshipped, force: false, bytes: null };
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
    // Keys are only compared, never opened, so they take pathKey's Windows case folding.
    const canonicalPaths = new Map<string, string>();
    const missingPaths = new Set<string>();
    const canonical = Effect.fnUntraced(function* (target: string) {
      if (isWslSharePath(target)) return pathKey(target);
      const resolved = path.resolve(target);
      const cached = canonicalPaths.get(resolved);
      if (cached !== undefined) return cached;
      const realPath = yield* realPathIfPresent(resolved);
      if (realPath === null) missingPaths.add(resolved);
      const key = pathKey(realPath ?? resolved);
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
    // A deleted thread without a branch owns only a scratch folder; any other path is not its own.
    const deletedThreads = yield* Effect.filter(
      yield* Effect.forEach(deletedRows, (row) =>
        decodeCleanupThread(row.payload_json).pipe(
          Effect.map((thread) => ({ ...thread, workspaceRoot: row.workspaceRoot })),
        ),
      ),
      (thread) =>
        thread.worktreePath === null
          ? Effect.succeed(false)
          : thread.branch !== null
            ? Effect.succeed(true)
            : canonical(thread.worktreePath).pipe(
                Effect.map(
                  (key) =>
                    scratchRoot !== null && pathKey(path.dirname(key)) === pathKey(scratchRoot),
                ),
              ),
    );
    const snapshot = yield* readThreads();
    const threadsById = new Map(snapshot.threads.map((thread) => [thread.id, thread]));
    const projectsById = new Map(snapshot.projects.map((entry) => [entry.id, entry]));
    // Failures are cached too, so one broken repository costs one fetch per sweep.
    const refreshedDefaultRefs = new Map<string, Map<string, Exit.Exit<void, GitCommandError>>>();
    const defaultBranches = new Map<string, string | null>();
    // Pre-lease screening caches project realPaths per sweep; under-lease checks always resolve afresh.
    const projectRealPaths = new Map<string, string>();
    const resolveDefaultBranch = Effect.fnUntraced(function* (
      repositoryCwd: string,
      remote: string,
    ) {
      const defaultBranchKey = `${repositoryCwd}\0${remote}`;
      let branch = defaultBranches.get(defaultBranchKey);
      if (branch !== undefined) return branch;
      branch = yield* git.resolveDefaultBranchName(repositoryCwd, remote);
      // Without a local HEAD ref, only the remote can identify its default;
      // a conventional name may be a feature branch.
      if (branch === null) {
        branch = yield* git
          .execute({
            operation: "StorageCleanup.resolveDefaultBranch",
            cwd: repositoryCwd,
            args: ["ls-remote", "--symref", "--", remote, "HEAD"],
            timeoutMs: 20_000,
          })
          .pipe(
            Effect.map(
              (result) => /^ref: refs\/heads\/(.+)\tHEAD\r?$/m.exec(result.stdout)?.[1] ?? null,
            ),
            Effect.orElseSucceed(() => null),
          );
      }
      defaultBranches.set(defaultBranchKey, branch);
      return branch;
    });
    // A cwd in a deleted folder cannot be resolved, so stored spellings are compared too.
    const occupiesKey = (
      worktreeKeys: ReadonlyArray<string>,
      targetKey: string,
      canonicalKey: string,
    ) => {
      for (const worktreeKey of worktreeKeys) {
        if (
          targetKey === worktreeKey ||
          canonicalKey === worktreeKey ||
          insideKey(worktreeKey, targetKey) ||
          insideKey(worktreeKey, canonicalKey)
        )
          return true;
      }
      return false;
    };
    const occupies = Effect.fnUntraced(function* (
      worktreePaths: ReadonlyArray<string>,
      target: string,
    ) {
      return occupiesKey(worktreePaths.map(pathKey), pathKey(target), yield* canonical(target));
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
    const readActiveSessions = Effect.fn("StorageCleanup.readActiveSessions")(function* () {
      const sessionRows = yield* sql<{ payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_provider_sessions
        WHERE rowid IN (
          SELECT rowid FROM orchestration_v2_projection_provider_sessions
            INDEXED BY orchestration_v2_projection_provider_sessions_instance_status_idx
          WHERE status <> 'stopped'
        )
      `.pipe(NodeSqliteClient.readOnly);
      return yield* Effect.forEach(sessionRows, (row) => decodeCleanupSession(row.payload_json));
    });
    let sweepSessions: Effect.Success<ReturnType<typeof readActiveSessions>> | undefined;
    const liveThreads = snapshot.threads.filter((thread) => thread.worktreePath !== null);
    const liveKeys = yield* Effect.forEach(
      liveThreads,
      (thread) => canonical(thread.worktreePath!),
      { concurrency: 8 },
    );
    const groups = Map.groupBy(liveThreads, (_thread, index) => liveKeys[index]!);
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
    ].filter((thread) => scope === "full" || "workspaceRoot" in thread);
    // Deleted threads can share a checkout. Reuse only reasons to keep it, never permission to remove it.
    const dirtyWorktrees = new Map<string, string>();
    for (const thread of candidates) {
      const worktreePath = path.resolve(thread.worktreePath!);
      examined.push(worktreePath);
      const settings = resolveWorktreeCleanup(serverSettings, thread.projectId);
      if (!worktreeCleanupEnabled(settings) || isWslSharePath(thread.worktreePath!)) continue;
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
      const settlementChain = deleted
        ? []
        : worktreeSettlementChain(thread, threadsById, now, serverSettings);
      const settledThread = settlementChain.at(-1);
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
        if (deleted && settings.worktreeOnDelete) waiting = true;
        return reason;
      };
      yield* Effect.gen(function* () {
        const taskFolder = yield* taskFolders.find(worktreePath);
        // Terminals, sessions and project folders anywhere in a task folder protect all of it.
        const guardedPath = taskFolder?.root ?? worktreePath;
        if (missingPaths.has(guardedPath)) return;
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
        // A key is resolved again on first use: its folder may since have become a link into this one.
        // Untraced, and reads the cache directly: it visits every thread for every folder on disk.
        const threadsElsewhereInFolder = Effect.fnUntraced(function* (keys: ReadonlyArray<string>) {
          const guardedKeys = [...new Set(guardedPaths.map(pathKey))];
          let count = 0;
          for (const key of keys) {
            if (key === worktreeKey) continue;
            const latestKey = canonicalPaths.get(key) ?? (yield* canonical(key));
            if (occupiesKey(guardedKeys, key, latestKey)) count++;
          }
          return count;
        });
        if (!exists) return;
        if (deleted && !settings.worktreeOnDelete) return keep("no rules apply");
        const elsewhere = yield* threadsElsewhereInFolder(liveKeys);
        if (elsewhere > 0 || (members.length > 1 && worktreeOwner(members) === undefined))
          return keep(`shared by ${members.length + elsewhere} threads`);
        if (project === undefined) return keep("project is unavailable");
        if (!group.every((member) => storageCleanupThreadIdle(member, now, serverSettings)))
          return keep(waitForStop("thread is running or has pending work"));
        if (thread.branch === null && !scratch) return keep("thread has no branch");
        if (group.some((member) => member.branch !== thread.branch))
          return keep("a subagent thread's branch differs from this worktree's branch");
        if (yield* hasTerminal(guardedPaths)) return keep(waitForStop("open terminal"));
        if (members.some((member) => pendingSettleScripts.has(member.id)))
          return keep(waitForStop("settle script is queued"));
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
        const subagentSettles = group.flatMap((member) =>
          member.lineage.relationshipToParent === "subagent" && member.settledAt !== null
            ? [DateTime.toEpochMillis(member.settledAt)]
            : [],
        );
        const allSubagents =
          !deleted && group.every((member) => member.lineage.relationshipToParent === "subagent");
        const subagentHours =
          allSubagents && subagentSettles.length === group.length
            ? settings.worktreeSubagentSettledAfterHours
            : null;
        const subagentSettledHours = Math.floor(
          (now - Math.max(activityAt, ...subagentSettles)) / HOUR_MS,
        );
        const subagentSettled = subagentHours !== null && subagentSettledHours >= subagentHours;
        // A worktree is unchanged before its first commit, so only finished threads qualify.
        const unchangedApplies =
          settings.worktreeUnchanged && (settledThread !== undefined || thread.archivedAt !== null);
        let eligible = deleted || old || settled || subagentSettled;
        let removalReason = deleted
          ? "thread was deleted"
          : old
            ? `inactive for ${formatDays(Math.floor((now - activityAt) / DAY_MS))}`
            : settled
              ? `settled for ${formatDays(settledDays)}`
              : `settled for ${formatHours(subagentSettledHours)}`;
        const notDueReason =
          subagentHours !== null
            ? `settled for ${subagentSettledHours} of ${formatHours(subagentHours)}`
            : !deleted && settings.worktreeAfterDays !== null
              ? `inactive for ${Math.floor((now - activityAt) / DAY_MS)} of ${formatDays(settings.worktreeAfterDays)}`
              : settings.worktreeSettledAfterDays !== null
                ? settledFor === null
                  ? "not settled"
                  : `settled for ${settledDays} of ${formatDays(settings.worktreeSettledAfterDays)}`
                : settings.worktreeOnMerge
                  ? "not merged"
                  : unchangedApplies
                    ? "has commits beyond the default branch"
                    : settings.worktreeUnchanged ||
                        (allSubagents && settings.worktreeSubagentSettledAfterHours !== null)
                      ? "not settled"
                      : "no rules apply";
        // The merge and unchanged rules read Git, which a scratch folder does not have.
        if (scratch && !eligible)
          return keep(
            settings.worktreeAfterDays !== null ||
              settings.worktreeSettledAfterDays !== null ||
              subagentHours !== null ||
              (allSubagents && settings.worktreeSubagentSettledAfterHours !== null)
              ? notDueReason
              : "no rules apply",
          );
        // Only Git-based rules can make a not-yet-due worktree eligible, so skip Git otherwise.
        if (!eligible && !unchangedApplies && !settings.worktreeOnMerge) return keep(notDueReason);
        // Re-read this path's threads and sessions so new activity cancels removal. Screening before
        // the lease reuses the sweep's snapshot; the check under the lease reads everything again.
        const blockedSinceCheck = Effect.fnUntraced(function* (fresh: boolean) {
          const latestProjects = fresh ? yield* projectStore.listShells() : snapshot.projects;
          if (
            yield* containsProjectRoot(
              guardedPaths,
              [project, ...latestProjects],
              fresh ? undefined : projectRealPaths,
            )
          )
            return "contains a project checkout";
          const bindings = fresh
            ? yield* projections.getThreadWorktreePaths({ includeArchived: true })
            : [];
          const bindingKeys = yield* Effect.forEach(bindings, (binding) =>
            canonical(binding.worktreePath),
          );
          const latest = bindings.filter((_binding, index) => bindingKeys[index] === worktreeKey);
          const latestElsewhere = yield* threadsElsewhereInFolder(bindingKeys);
          if (latestElsewhere > 0) return `shared by ${members.length + latestElsewhere} threads`;
          if (yield* hasTerminal(guardedPaths)) return waitForStop("open terminal");
          const latestThreadIds = fresh
            ? latest.map((binding) => binding.threadId)
            : group.map((member) => member.id);
          if (latestThreadIds.some((threadId) => pendingSettleScripts.has(threadId)))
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
          if (fresh) {
            const latestShells = yield* Effect.forEach(
              latest,
              (entry) => projections.getThreadShell(entry.threadId),
              { concurrency: 8 },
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
                  (shell.settledAt !== null &&
                    !Equal.equals(shell.updatedAt, previous.updatedAt)) ||
                  !storageCleanupThreadIdle(shell, now, serverSettings) ||
                  latestKeys[index] !== worktreeKey ||
                  storageCleanupActivityAt(shell) !== storageCleanupActivityAt(previous)
                );
              })
            )
              return waitForStop("thread activity or shared worktree changed since check");
            if (settlementChain.length > 1) {
              const ancestors = yield* Effect.forEach(
                settlementChain.slice(1),
                (ancestor) => projections.getThreadShell(ancestor.id),
                { concurrency: 8 },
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
          }
          // Sessions can outlive their run and can be shared across app threads.
          const sessions = fresh
            ? yield* readActiveSessions()
            : (sweepSessions ??= yield* readActiveSessions());
          // Ready persisted sessions may have released their runtime; only live sessions protect the path.
          for (const session of sessions) {
            if (
              (yield* occupies(guardedPaths, session.cwd)) &&
              (yield* providerSessions.isLive(session.id))
            )
              return waitForStop("provider session is still open");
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
        const freedNames = new Set<string>();
        // A worktree that stays for its local changes still gives back what can be reinstalled.
        const keepAndFree = Effect.fnUntraced(function* (
          checkoutPath: string,
          reason: string,
          /** The commit that passed the rules. */
          checkedHead: string,
          /** As `branchChanged` takes them. */
          branch: string | null | undefined,
          mergedHead?: string,
        ) {
          const blocked = Effect.fnUntraced(function* (fresh: boolean) {
            return (
              (yield* worktreePathReason(checkoutPath)) !== null ||
              // A lock asks Git to leave the worktree alone, and removal honors it.
              (yield* fs.exists(path.join(yield* worktreeAdminDir(checkoutPath), "locked"))) ||
              (yield* blockedSinceCheck(fresh)) !== null ||
              (yield* settingsChangedSinceCheck)
            );
          });
          const freed = yield* Effect.gen(function* () {
            if (yield* blocked(false)) return null;
            const root = yield* fs.realPath(checkoutPath);
            const chosen = yield* measureRebuildable(root, settings, activityAt, trigger);
            const { folders } = chosen;
            if (folders.length === 0) return null;
            return yield* withWorkspaceLease(
              worktreePath,
              Effect.gen(function* () {
                // The walk takes time: a turn may have started, or a file may have entered Git.
                if (yield* blocked(true)) return null;
                if (yield* branchChanged(root, branch, mergedHead)) return "changed";
                const head = yield* git.resolveCommit({ cwd: root, revision: "HEAD" });
                if (head.commitSha !== checkedHead) return null;
                const current = new Set((yield* rebuildableFolders(root, settings)).flat());
                if (!folders.every((folder) => current.has(folder))) return null;
                const whole = yield* Effect.filter(folders, (folder) =>
                  Effect.map(holdsCutDelete(folder), (cut) => !cut),
                );
                yield* removeWorktreeRebuildableFolders(root, folders).pipe(
                  // Once it starts deleting, a delete that fails still took the install.
                  Effect.tapError(() =>
                    Effect.map(Effect.filter(whole, holdsCutDelete), (cut) => {
                      for (const folder of cut) freedNames.add(path.basename(folder));
                    }),
                  ),
                );
                yield* Effect.logInfo("storage cleanup freed a kept worktree", {
                  threadId: thread.id,
                  folders: folders.length,
                });
                return chosen;
              }),
            );
          }).pipe(Effect.result);
          const keptEntry = { ...entry, path: checkoutPath, reason: sentence(reason) };
          if (freed._tag === "Failure") {
            entries.push({
              ...keptEntry,
              outcome: "failed",
              reason: `${keptEntry.reason}. ${cleanupFailureReason(freed.failure)}`,
            });
            yield* Effect.logWarning("storage cleanup could not free a kept worktree", {
              threadId: thread.id,
              error: freed.failure,
            });
            return;
          }
          if (freed.success === null) {
            entries.push(keptEntry);
            return;
          }
          if (freed.success === "changed") {
            entries.push({ ...keptEntry, reason: sentence("repository or branch changed") });
            return;
          }
          const names = new Set(freed.success.folders.map((folder) => path.basename(folder)));
          for (const name of names) freedNames.add(name);
          entries.push({
            ...keptEntry,
            reason: `${keptEntry.reason}. Deleted ${formatNames(names)} to free disk space`,
            ...(freed.success.bytes > 0 ? { bytesFreed: freed.success.bytes } : {}),
          });
        });
        const noteFreedInThread = Effect.suspend(() => {
          const shell = group.find((member) => member.id === thread.id);
          return shell === undefined || freedNames.size === 0
            ? Effect.void
            : noteFreed(shell, freedNames);
        });
        if (scratch) {
          const threadIds = group.map((member) => member.id);
          const blocked =
            (yield* scratchKeepReason(worktreePath, threadIds, settings, false)) ??
            (yield* blockedSinceCheck(false));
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
                (yield* scratchKeepReason(worktreePath, threadIds, settings, true)) ??
                (yield* blockedSinceCheck(true));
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
        // set when that commit is on no branch and a merged pull request holds it. `trackedHeads`
        // are the tracked checkouts' commits whose merged pull requests passed the merge rule.
        const removeTaskFolder = Effect.fnUntraced(function* (
          taskFolder: TaskFolder,
          projectHead: string | null,
          mergedHead?: string,
          trackedHeads: ReadonlyMap<string, string> | null = null,
        ) {
          const blockedTaskFolder = yield* blockedSinceCheck(false);
          if (blockedTaskFolder !== null) return keep(blockedTaskFolder);
          const freeableCheckouts = new Map<string, string>();
          const keptChanged: Array<Parameters<typeof keepAndFree>> = [];
          yield* withWorkspaceLease(
            worktreePath,
            Effect.gen(function* () {
              const blockedSinceLease = yield* blockedSinceCheck(true);
              if (blockedSinceLease !== null) return keep(blockedSinceLease);
              if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
              const checkoutBytes = new Map<string, number | null>();
              const adminDirs = new Map<string, string>();
              // Each checkout passes the checks a single worktree does, or it stays.
              const result = yield* taskFolders.remove({
                root: taskFolder.root,
                force: false,
                forget: deleted,
                resumeBranch: deleted ? undefined : thread.branch,
                projectCommands: TaskFolders.projectCommandsForLink(thread.linkOrigin),
                inspect: (checkout, phase) =>
                  worktreeAdminDir(checkout.worktreePath).pipe(
                    Effect.map((adminDir) => adminDirs.set(checkout.worktreePath, adminDir)),
                    Effect.ignore,
                    Effect.andThen(
                      inspectCheckout(
                        checkout.worktreePath,
                        phase,
                        settings,
                        settingsChangedSinceCheck,
                        projectHead === null
                          ? Effect.succeed(null)
                          : unshippedReason(taskFolder, checkout, projectHead, trackedHeads),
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
                    Effect.tap((inspected) =>
                      Effect.sync(() => {
                        checkoutBytes.set(checkout.worktreePath, inspected.bytes);
                        if ("freeableAt" in inspected && inspected.freeableAt !== null)
                          freeableCheckouts.set(checkout.worktreePath, inspected.freeableAt);
                        else freeableCheckouts.delete(checkout.worktreePath);
                      }),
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
                const checkedHead = freeableCheckouts.get(keptCheckout.path);
                if (checkedHead !== undefined) {
                  keptChanged.push([
                    keptCheckout.path,
                    keptCheckout.reason,
                    checkedHead,
                    undefined,
                    keptCheckout.path === taskFolder.projectPath ? mergedHead : undefined,
                  ]);
                  continue;
                }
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
          // After the lease: measuring packages takes time, and a starting turn waits on it.
          for (const checkout of keptChanged) yield* keepAndFree(...checkout);
          yield* noteFreedInThread;
        });
        if (taskFolder !== null && eligible) return yield* removeTaskFolder(taskFolder, null);
        // The merge and unchanged rules read the thread's branch in the project checkout.
        if (taskFolder !== null && !taskFolder.projectIsWorktree) return keep(notDueReason);
        // Only the task folder's root was checked above; its checkout may already be gone.
        if (taskFolder !== null && !(yield* fs.exists(worktreePath))) return;
        const checkoutKey = `${thread.projectId}\0${thread.branch}\0${worktreeKey}`;
        const dirtyReason = dirtyWorktrees.get(checkoutKey);
        if (dirtyReason !== undefined) return keep(dirtyReason);
        const pathReason = yield* worktreePathReason(worktreePath);
        if (pathReason !== null) return keep(pathReason);
        if (
          yield* containsProjectRoot(
            worktreePaths,
            [project, ...snapshot.projects],
            projectRealPaths,
          )
        )
          return keep("contains a project checkout");
        // Moving a project breaks its worktrees' Git link, which would read as a changed branch.
        if (!eligible) {
          const root = yield* fs.stat(path.resolve(project.workspaceRoot)).pipe(
            Effect.catchIf(
              (error) => error.reason._tag === "NotFound" || errorCode(error) === "ENOTDIR",
              () => Effect.succeed(null),
            ),
          );
          if (root?.type !== "Directory") return keep("project folder is missing");
        }
        const changed = yield* branchChanged(worktreePath, thread.branch);
        if (changed === "unborn") return keep("branch ref is missing");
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
        const head = yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" });
        let trackedHeads: ReadonlyMap<string, string> | null = null;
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
          // The project checkout has nothing of its own to ship and no pull request to wait for.
          let trackedPullRequests = false;
          if (remote === null) {
            if (!unchangedApplies)
              return yield* keepNotDue(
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
            if (projectHead.exitCode !== 0)
              return yield* keepNotDue("project branch is unavailable");
            defaultRef = trimAsciiWhitespace(projectHead.stdout);
            branch = defaultRef.slice("refs/heads/".length);
          } else {
            branch = yield* resolveDefaultBranch(repositoryCwd, remote);
            if (branch === null) return yield* keepNotDue("default branch is unavailable");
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
          // A rebase or cherry-pick land rewrites SHAs; patch-equivalent commits still count.
          // Merge commits have no patch id, so `--cherry-pick` never drops them.
          const integrated =
            ancestor.exitCode === 0 ||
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
          eligible = !detached && integrated && unchangedApplies;
          if (eligible)
            removalReason =
              remote === null
                ? "no commits beyond the project branch"
                : "no commits beyond the default branch";
          // A subagent's isolated branch ships through its parent's pull request or a direct
          // merge, never a pull request of its own, so a finished one counts once on the default.
          const subagentFinished =
            settings.worktreeOnMerge &&
            thread.lineage.relationshipToParent === "subagent" &&
            settledThread !== undefined;
          if (!eligible && !detached && integrated && remote !== null && subagentFinished) {
            eligible = true;
            removalReason = "work is on the default branch";
          }
          if (detached && remote !== null) {
            // A review checkout sits on the pull request's head, under a branch name of its own.
            const pullRequest = yield* gitManager.commitPullRequest({
              cwd: worktreePath,
              commit: head.commitSha,
            });
            eligible = storageCleanupPullRequestMerged(pullRequest, {
              branch: pullRequest?.headRef ?? "",
              defaultBranch: branch,
              headSha: head.commitSha,
              integrated: false,
            });
            if (eligible) removalReason = "pull request was merged";
          } else if (
            !eligible &&
            remote !== null &&
            settings.worktreeOnMerge &&
            thread.branch !== null
          ) {
            const pullRequest = yield* gitManager.branchPullRequest(
              { cwd: worktreePath, branch: thread.branch },
              { refresh: true, retryFailure: trigger === "manual", includeHeadRepository: true },
            );
            const checkedOut =
              pullRequest?.state === "merged" &&
              pullRequest.headRef !== thread.branch &&
              (yield* gitManager.checkedOutPullRequest({
                cwd: worktreePath,
                branch: thread.branch,
                url: pullRequest.url,
              }));
            eligible = storageCleanupPullRequestMerged(pullRequest, {
              branch: thread.branch,
              defaultBranch: branch,
              headSha: head.commitSha,
              integrated,
              checkedOut,
            });
            if (eligible) removalReason = "pull request was merged";
            trackedPullRequests = !eligible && pullRequest === null && integrated;
          }
          // A task's pull request can be in a tracked repository while the project checkout has
          // no commits. Each tracked checkout with a pull request needs it merged at its HEAD.
          if (trackedPullRequests && thread.branch !== null && taskFolder !== null) {
            const merged = new Map<string, string>();
            let unmerged = false;
            for (const checkout of taskFolder.repositories) {
              if (!(yield* fs.exists(checkout.worktreePath))) continue;
              const checkoutRemotes = yield* git.execute({
                operation: "StorageCleanup.listRemotes",
                cwd: checkout.worktreePath,
                args: ["remote"],
              });
              if (checkoutRemotes.stdout.trim() === "") continue;
              unmerged = (yield* branchChanged(checkout.worktreePath, thread.branch)) !== false;
              if (unmerged) break;
              // Read before the lookup, so a commit made during it cannot pass as the merged one.
              const checkoutHead = (yield* git.resolveCommit({
                cwd: checkout.worktreePath,
                revision: "HEAD",
              })).commitSha;
              const pullRequest = yield* gitManager.branchPullRequest(
                { cwd: checkout.worktreePath, branch: thread.branch },
                { refresh: true, retryFailure: trigger === "manual", includeHeadRepository: true },
              );
              if (pullRequest === null) continue;
              const checkoutDefault =
                pullRequest.state === "merged"
                  ? yield* resolveDefaultBranch(
                      checkout.repositoryPath,
                      yield* git.resolvePrimaryRemoteName(checkout.repositoryPath),
                    )
                  : null;
              unmerged =
                checkoutDefault === null ||
                !storageCleanupPullRequestMerged(pullRequest, {
                  branch: thread.branch,
                  defaultBranch: checkoutDefault,
                  headSha: checkoutHead,
                  integrated: false,
                });
              if (unmerged) break;
              merged.set(checkout.worktreePath, checkoutHead);
            }
            if (!unmerged && merged.size > 0) {
              eligible = true;
              removalReason = "pull request was merged";
              trackedHeads = merged;
            }
          }
          // Squash and rebase merges leave a subagent's commits off the default branch, so
          // its work counts as shipped when a parent's merged pull request head contains it.
          if (!eligible && !detached && subagentFinished && remote !== null) {
            const seen = new Set<string>([thread.id]);
            let child: Pick<OrchestrationV2ThreadShell, "lineage"> = thread;
            while (!eligible && child.lineage.relationshipToParent === "subagent") {
              const parent = threadsById.get(child.lineage.parentThreadId!);
              if (parent === undefined || seen.has(parent.id)) break;
              seen.add(parent.id);
              child = parent;
              // Another project's branch of the same name is unrelated work.
              if (
                parent.branch === null ||
                parent.branch === thread.branch ||
                parent.projectId !== thread.projectId
              )
                continue;
              const pullRequest = yield* gitManager.branchPullRequest(
                { cwd: worktreePath, branch: parent.branch },
                { refresh: true, retryFailure: trigger === "manual", includeHeadRepository: true },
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
            return yield* keepNotDue(
              integrated ? notDueReason : "has commits beyond the project branch",
            );
        }
        if (!eligible) return yield* keepNotDue(notDueReason);
        const mergedHead = detached ? head.commitSha : undefined;
        if (taskFolder !== null)
          return yield* removeTaskFolder(taskFolder, head.commitSha, mergedHead, trackedHeads);
        // Its missing files would count as local changes and keep it forever.
        const stoppedAdminDir = Option.getOrNull(yield* linkedAdminDir(worktreePath));
        if (
          stoppedAdminDir !== null &&
          (yield* fs.exists(path.join(stoppedAdminDir, REMOVAL_MARK)))
        )
          yield* withWorkspaceLease(
            worktreePath,
            undoStoppedRemoval(worktreePath, stoppedAdminDir),
          );
        // A full status walks the whole checkout, so only a removable worktree pays for it.
        const changes = yield* localChangesReason(worktreePath, settings);
        if (changes !== null) {
          dirtyWorktrees.set(checkoutKey, changes);
          if (deleted && settings.worktreeOnDelete) kept.push(worktreePath);
          yield* keepAndFree(worktreePath, changes, head.commitSha, thread.branch, mergedHead);
          return yield* noteFreedInThread;
        }
        const blocked = yield* blockedSinceCheck(false);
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
            const blockedWhileMeasuring = yield* blockedSinceCheck(true);
            if (blockedWhileMeasuring !== null) return keep(blockedWhileMeasuring);
            if (yield* branchChanged(worktreePath, thread.branch, mergedHead))
              return keep("repository or branch changed since check");
            if (
              (yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" })).commitSha !==
              head.commitSha
            )
              return keep("commit changed since check");
            const gitlinks: Gitlink[] = [];
            const finalChanges = yield* localChangesReason(
              worktreePath,
              settings,
              undefined,
              gitlinks,
            );
            if (finalChanges !== null) return keep(finalChanges);
            if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
            const notRemoved = yield* removeCheckedWorktree(
              worktreePath,
              yield* worktreeRepository(worktreePath),
              settings,
              entry,
              gitlinks,
              deleted ? {} : { keepHeadOf: thread.branch },
            );
            if (notRemoved !== null) return keep(notRemoved);
            entries.push({ ...entry, outcome: "removed", reason: sentence(removalReason), bytes });
            yield* gitManager.invalidateStatus(project.workspaceRoot);
            // The thread's branch and path, and the head kept above, let a resume recreate it.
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
    if (scope === "full")
      yield* reportOrphanWorktrees(
        roots,
        yield* projectStore.list({ includeDeleted: true }),
        serverSettings,
        entries,
        scratchRoot,
        trigger,
      );
    return { waiting, kept, examined };
  });

  type Owner = { threadId: ThreadId; parentThreadId: ThreadId | null };
  // Re-import takes the same thread lock. Follow-up commands lock parents before children.
  const withOwnerLocks = <A, E, R>(owners: Owner[], effect: Effect.Effect<A, E, R>) => {
    const pending = new Map(owners.map((owner) => [owner.threadId, owner]));
    const ordered: ThreadId[] = [];
    for (const id of [...pending.keys()].sort()) {
      const chain: ThreadId[] = [];
      let owner = pending.get(id);
      while (owner) {
        pending.delete(owner.threadId);
        chain.push(owner.threadId);
        owner = owner.parentThreadId === null ? undefined : pending.get(owner.parentThreadId);
      }
      ordered.push(...chain.reverse());
    }
    return ordered.reduceRight((locked, id) => threadCommands.withLock(id, locked), effect);
  };

  // A deleted thread's base provider log is never rotated, so only its tombstone marks it as expired.
  const deletedThreadProviderLogs = Effect.fn("StorageCleanup.deletedThreadProviderLogs")(
    function* (logsRoot: string) {
      const rows = yield* sql<Owner & { deleted: number }>`
        SELECT thread_id AS "threadId", 0 AS deleted, NULL AS "parentThreadId"
        FROM orchestration_v2_projection_threads
          INDEXED BY orchestration_v2_projection_threads_project_settled_idx
        WHERE deleted_at IS NULL
        UNION ALL
        SELECT thread_id, 1, CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.lineage.parentThreadId') END
        FROM orchestration_v2_projection_threads
          INDEXED BY orchestration_v2_projection_threads_deleted_idx
        WHERE deleted_at IS NOT NULL
      `.pipe(NodeSqliteClient.readOnly);
      const relative = (threadId: string) =>
        path.relative(logsRoot, providerThreadLogPath(config.providerEventLogPath, threadId));
      // Thread ids that normalize to the same file name keep it while any of them is live.
      const live = new Set(rows.filter((row) => !row.deleted).map((row) => relative(row.threadId)));
      return Map.groupBy(
        rows.filter((row) => row.deleted && !live.has(relative(row.threadId))),
        (row) => relative(row.threadId),
      );
    },
  );

  const cleanFiles = Effect.fn("StorageCleanup.cleanFiles")(function* (
    root: string,
    days: number | null,
    now: number,
    rotatedLogs: boolean,
    removed: { files: number; bytes: number },
  ) {
    if (days === null || !(yield* fs.exists(root))) return removed;
    const deletedThreadLogs = rotatedLogs ? yield* deletedThreadProviderLogs(root) : undefined;
    const expiredLogs: string[] = [];
    const logOwners = new Map<ThreadId, Owner>();
    // A symlinked parent (a linked T3 home) is fine; a symlinked folder is not.
    const realRoot = yield* fs.realPath(root);
    const realParent = yield* fs.realPath(path.dirname(root));
    if (realRoot !== path.join(realParent, path.basename(root))) return removed;
    const expired = (stat: FileSystem.File.Info) =>
      Option.exists(stat.mtime, (modified) => modified.getTime() < now - days * DAY_MS);
    const remove = Effect.fn("StorageCleanup.removeFile")(function* (
      target: string,
      stat: FileSystem.File.Info,
    ) {
      const current = (yield* settingsService.getSettings).storageCleanup;
      if ((rotatedLogs ? current.logsAfterDays : current.browserArtifactsAfterDays) !== days)
        return false;
      yield* fs.remove(target);
      removed.files++;
      removed.bytes += reclaimableFileBytes(stat);
      return true;
    });
    const visit = Effect.fn("StorageCleanup.visitFiles")(function* (
      directory: string,
    ): Effect.fn.Return<void, PlatformError.PlatformError | ServerSettingsError> {
      for (const { name, type } of yield* fs.readDirectoryEntries(directory)) {
        const target = path.join(directory, name);
        if (!inside(realRoot, target)) continue;
        const owners = deletedThreadLogs?.get(path.relative(realRoot, target));
        const eligibleFile =
          !rotatedLogs || /\.(?:log|ndjson)\.\d+$/.test(name) || owners !== undefined;
        if (type === "SymbolicLink" || (type === "File" && !eligibleFile)) continue;
        const stat = yield* fs.lstat(target);
        if (stat.type === "SymbolicLink") continue;
        if ((yield* fs.realPath(target)) !== target) continue;
        if (stat.type === "Directory" && rotatedLogs) {
          yield* visit(target);
        } else if (stat.type === "File" && eligibleFile && expired(stat)) {
          if (owners) {
            expiredLogs.push(target);
            for (const owner of owners) logOwners.set(owner.threadId, owner);
          } else if (!(yield* remove(target, stat))) return;
        }
      }
    });
    yield* visit(realRoot);
    if (expiredLogs.length > 0) {
      yield* withOwnerLocks(
        [...logOwners.values()],
        Effect.gen(function* () {
          const current = yield* deletedThreadProviderLogs(root);
          for (const target of expiredLogs) {
            // Leave newly colliding owners for the next sweep unless we locked them all.
            const owners = current.get(path.relative(realRoot, target));
            if (!owners?.every((owner) => logOwners.has(owner.threadId))) continue;
            const stat = yield* fs
              .lstat(target)
              .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
            if (stat?.type !== "File" || !expired(stat)) continue;
            const real = yield* fs
              .realPath(target)
              .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
            if (real === target && !(yield* remove(target, stat))) return;
          }
        }),
      );
    }
    return removed;
  });

  /**
   * Finished subagent chats under a finished owner. A page is one read-only query: the
   * candidates after `cursor`, oldest first, each with whether its owner is settled and neither
   * pinned nor snoozed. The owner is the first ancestor that is not itself a subagent, so a
   * fork or side chat owns its subagents instead of the chat it was forked from.
   */
  const readSubagentChatPage = Effect.fn("StorageCleanup.readSubagentChatPage")(function* (
    cutoff: string,
    now: string,
    cursor: { readonly updatedAt: string; readonly threadId: string },
  ) {
    return yield* sql<{ threadId: string; updatedAt: string; rootFinished: number }>`
      WITH RECURSIVE
      candidates AS (
        SELECT t.thread_id, t.updated_at,
          json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent_id
        FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NULL
          AND json_valid(t.payload_json)
          AND t.updated_at < ${cutoff}
          AND (t.updated_at, t.thread_id) > (${cursor.updatedAt}, ${cursor.threadId})
          AND json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
          AND json_extract(t.payload_json, '$.lineage.parentThreadId') IS NOT NULL
          AND (t.archived_at IS NOT NULL OR json_extract(t.payload_json, '$.settledAt') IS NOT NULL)
          AND json_extract(t.payload_json, '$.pinnedAt') IS NULL
          AND COALESCE(json_extract(t.payload_json, '$.snoozedUntil'), '') <= ${now}
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs r
            WHERE r.thread_id = t.thread_id
              AND r.status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
          )
        ORDER BY t.updated_at, t.thread_id
        LIMIT ${SUBAGENT_CHAT_PAGE}
      ),
      ancestry(candidate_id, ancestor_id, depth) AS (
        SELECT thread_id, parent_id, 1 FROM candidates
        UNION ALL
        SELECT a.candidate_id, json_extract(p.payload_json, '$.lineage.parentThreadId'), a.depth + 1
        FROM ancestry a
        JOIN orchestration_v2_projection_threads p ON p.thread_id = a.ancestor_id
        WHERE a.depth < 32
          AND json_extract(p.payload_json, '$.lineage.relationshipToParent') IS 'subagent'
          AND json_extract(p.payload_json, '$.lineage.parentThreadId') IS NOT NULL
      )
      SELECT c.thread_id AS "threadId", c.updated_at AS "updatedAt",
        EXISTS (
          SELECT 1 FROM ancestry a
          JOIN orchestration_v2_projection_threads root ON root.thread_id = a.ancestor_id
          WHERE a.candidate_id = c.thread_id
            AND json_extract(root.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
            AND (
              root.deleted_at IS NOT NULL
              OR root.archived_at IS NOT NULL
              OR json_extract(root.payload_json, '$.settledAt') IS NOT NULL
            )
            AND json_extract(root.payload_json, '$.pinnedAt') IS NULL
            AND COALESCE(json_extract(root.payload_json, '$.snoozedUntil'), '') <= ${now}
        ) AS "rootFinished"
      FROM candidates c
      ORDER BY c.updated_at, c.thread_id
    `.pipe(NodeSqliteClient.readOnly);
  });

  // What the subagent rule reports. A pass runs in its own fiber, so the sweep only reads this.
  const subagentPrune = {
    running: false,
    ran: false,
    deleted: 0,
    failed: 0,
    stopped: false,
    error: null as string | null,
  };
  const subagentChatsEntry = (): StorageCleanupReportEntry => {
    const { running, ran, deleted, failed, stopped, error } = subagentPrune;
    const count = (n: number) => n.toLocaleString("en-US");
    const detail = [
      deleted > 0
        ? `Deleted ${count(deleted)} finished subagent ${deleted === 1 ? "chat" : "chats"}`
        : null,
      failed > 0 ? `${count(failed)} could not be deleted` : null,
      stopped ? "stopped early because a purge was slow" : null,
    ]
      .filter(Boolean)
      .join("; ");
    return {
      kind: "subagent-chats",
      outcome:
        error !== null || (failed > 0 && deleted === 0 && !running)
          ? "failed"
          : deleted > 0
            ? "removed"
            : "kept",
      reason:
        error !== null
          ? error
          : running
            ? detail === ""
              ? "Looking for finished subagent chats to delete"
              : `In progress. ${detail}`
            : !ran
              ? "No pass has run yet"
              : detail === ""
                ? "No finished subagent chats are old enough"
                : detail,
      path: null,
      projectPath: null,
      threadId: null,
      threadTitle: null,
      bytes: null,
      files: null,
    };
  };

  const pruneSubagentChats = Effect.fn("StorageCleanup.pruneSubagentChats")(function* (
    days: number,
    now: number,
  ) {
    const cutoff = DateTime.formatIso(DateTime.makeUnsafe(now - days * DAY_MS));
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(now));
    const state = subagentPrune;
    let cursor = { updatedAt: "", threadId: "" };
    // Sleeping a multiple of the dispatch and purge time keeps the pass at 25% duty, so a large
    // backlog cannot stall the server. The purge wait counts: it runs in the shared slots.
    let sliceStarted = yield* Clock.monotonicTimeNanos;
    const pace = Effect.gen(function* () {
      const elapsed = (yield* Clock.monotonicTimeNanos) - sliceStarted;
      if (elapsed < 25_000_000n) return;
      yield* Effect.sleep((Number(elapsed) / 1_000_000) * SUBAGENT_PRUNE_SLEEP_FACTOR);
      sliceStarted = yield* Clock.monotonicTimeNanos;
    });
    while (!state.stopped && state.deleted + state.failed < SUBAGENT_CHATS_PER_PASS) {
      // A pass can run for hours; turning the setting off must end it.
      const current = yield* settingsService.getSettings;
      if (current.storageCleanup.subagentChatsAfterDays === null) return;
      const page = yield* readSubagentChatPage(cutoff, nowIso, cursor);
      yield* pace;
      for (const row of page) {
        if (row.rootFinished === 0) continue;
        if (state.deleted + state.failed >= SUBAGENT_CHATS_PER_PASS) break;
        // A rejected command id is refused forever, so each pass uses its own. The candidate
        // query re-reads state, which is what keeps a retry from deleting anything twice.
        const commandId = CommandId.make(`storage-cleanup:subagent-chat:${row.threadId}:${now}`);
        const accepted = yield* engine
          .dispatch({ type: "thread.delete", commandId, threadId: ThreadId.make(row.threadId) })
          .pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.logWarning("storage cleanup could not delete a subagent chat", {
                threadId: row.threadId,
                error,
              }).pipe(Effect.as(false)),
            ),
          );
        if (accepted) {
          state.deleted++;
          // The purge runs in the shared background slots, so wait for it before the next delete.
          const purged = yield* effectOutbox
            .awaitSettled(`effect:${commandId}:thread-content.purge`)
            .pipe(
              Effect.timeoutOption(SUBAGENT_PURGE_TIMEOUT_MS),
              Effect.catch((error) =>
                Effect.logWarning("storage cleanup could not watch a chat purge", { error }).pipe(
                  Effect.as(Option.none<void>()),
                ),
              ),
            );
          if (Option.isNone(purged)) {
            state.stopped = true;
            break;
          }
        } else state.failed++;
        yield* pace;
      }
      const last = page.at(-1);
      if (page.length < SUBAGENT_CHAT_PAGE || last === undefined) break;
      cursor = { updatedAt: last.updatedAt, threadId: last.threadId };
    }
  });

  const reportRef = yield* SubscriptionRef.make<StorageCleanupReport | null>(null);
  const restoreHoldCommand = (ref: HeldCheckpointRef) =>
    ref.symref === ""
      ? `create ${ref.ref}\0${ref.oid}\0delete ${ref.holdRef}\0${ref.oid}\0`
      : `symref-create ${ref.ref}\0${ref.symref}\0delete ${ref.holdRef}\0${ref.oid}\0`;
  const dropHoldCommand = (ref: HeldCheckpointRef) => `delete ${ref.holdRef}\0${ref.oid}\0`;
  const restoreHeldCheckpointRefs = Effect.fn("StorageCleanup.restoreCheckpointRefs")(function* (
    store: string,
    holds: ReadonlyArray<HeldCheckpointRef>,
  ) {
    if (holds.length === 0) return [] as HeldCheckpointRef[];
    const gitDirArgs = CheckpointShadowRepo.gitDirArgs(store);
    const runUpdate = (stdin: string) =>
      git.execute({
        operation: "StorageCleanup.restoreCheckpointRefs",
        cwd: store,
        args: [
          ...gitDirArgs,
          "-c",
          "core.hooksPath=/dev/null",
          "update-ref",
          "--no-deref",
          "-z",
          "--stdin",
        ],
        env: { LC_ALL: "C" },
        stdin,
        allowNonZeroExit: true,
      });
    const refExists = (ref: string) => {
      const check = (args: ReadonlyArray<string>) =>
        git
          .execute({
            operation: "StorageCleanup.restoreCheckpointRefs",
            cwd: store,
            args: [...gitDirArgs, ...args],
            allowNonZeroExit: true,
          })
          .pipe(Effect.map((result) => result.exitCode === 0));
      return Effect.gen(function* () {
        return (
          (yield* check(["show-ref", "--verify", "--quiet", ref])) ||
          (yield* check(["symbolic-ref", "--quiet", ref]))
        );
      });
    };
    const remaining: HeldCheckpointRef[] = [];
    const batch = yield* runUpdate(holds.map(restoreHoldCommand).join(""));
    if (batch.exitCode === 0) return remaining;
    for (const hold of holds) {
      const restored = yield* runUpdate(restoreHoldCommand(hold));
      if (restored.exitCode === 0) continue;
      const alreadyPresent =
        restored.stderr.includes("reference already exists") || (yield* refExists(hold.ref));
      if (alreadyPresent) {
        const dropped = yield* runUpdate(dropHoldCommand(hold));
        if (dropped.exitCode === 0) continue;
      }
      remaining.push(hold);
    }
    return remaining;
  });
  const dropHeldCheckpointRefs = Effect.fn("StorageCleanup.dropHeldCheckpointRefs")(function* (
    store: string,
    holds: ReadonlyArray<HeldCheckpointRef>,
  ) {
    if (holds.length === 0) return [] as HeldCheckpointRef[];
    const gitDirArgs = CheckpointShadowRepo.gitDirArgs(store);
    const runDrop = (stdin: string) =>
      git
        .execute({
          operation: "StorageCleanup.dropHeldCheckpointRefs",
          cwd: store,
          args: [
            ...gitDirArgs,
            "-c",
            "core.hooksPath=/dev/null",
            "update-ref",
            "--no-deref",
            "-z",
            "--stdin",
          ],
          stdin,
          allowNonZeroExit: true,
        })
        .pipe(Effect.map((result) => result.exitCode === 0));
    const remaining: HeldCheckpointRef[] = [];
    if (yield* runDrop(holds.map(dropHoldCommand).join(""))) return remaining;
    for (const hold of holds) {
      if (!(yield* runDrop(dropHoldCommand(hold)))) remaining.push(hold);
    }
    return remaining;
  });
  const makeSymrefHoldTag = Effect.fn("StorageCleanup.makeSymrefHoldTag")(function* (
    store: string,
    oid: string,
    symref: string,
  ) {
    const gitDirArgs = CheckpointShadowRepo.gitDirArgs(store);
    const type = (yield* git.execute({
      operation: "StorageCleanup.makeSymrefHoldTag",
      cwd: store,
      args: [...gitDirArgs, "cat-file", "-t", oid],
    })).stdout.trim();
    const tag = yield* git.execute({
      operation: "StorageCleanup.makeSymrefHoldTag",
      cwd: store,
      args: [...gitDirArgs, "mktag"],
      stdin: `object ${oid}\ntype ${type}\ntag t3-hold\ntagger T3 Cleanup <cleanup@t3.local> 0 +0000\n\n${symref}\n`,
    });
    return tag.stdout.trim();
  });
  const deleteScopedCheckpointRefs = Effect.fn("StorageCleanup.deleteScopedCheckpointRefs")(
    function* (
      store: string,
      owners: ReadonlyMap<string, string>,
      scopeIdByPrefix: ReadonlyMap<string, string>,
      stillExpired: (
        threadIds: ReadonlyArray<string>,
      ) => Effect.Effect<ReadonlySet<string>, SqlError.SqlError>,
      holdFor: (
        threadId: string,
        ref: string,
        symref: string,
      ) => {
        readonly holdRef: string;
        readonly replace?: HeldCheckpointRef;
      } | null,
      afterDelete: (
        deletedCount: number,
        staged: ReadonlyArray<{
          readonly threadId: string;
          readonly ref: string;
          readonly holdRef: string;
        }>,
      ) => Effect.Effect<
        ReadonlySet<string>,
        SqlError.SqlError | GitCommandError | PlatformError.PlatformError
      >,
    ) {
      const gitDirArgs = CheckpointShadowRepo.gitDirArgs(store);
      let complete = true;
      const owned = [...owners.keys()];
      const ownerOf = (ref: string) => owners.get(ref.slice(0, ref.lastIndexOf("/") + 1));
      const ownedCheckpointRef = (line: string) => {
        const [name = "", oid = "", symref = ""] = line.split("\0");
        const ordinalStart = name.lastIndexOf("/") + 1;
        const prefix = name.slice(0, ordinalStart);
        const ordinal = name.slice(ordinalStart);
        return owners.has(prefix) &&
          (/^(0|[1-9]\d*)$/.test(ordinal) ||
            (scopeIdByPrefix.has(prefix) && /^[1-9]\d*-(?:refused-)?start$/.test(ordinal)))
          ? [{ name, oid, symref }]
          : [];
      };
      type CheckpointRefEntry = ReturnType<typeof ownedCheckpointRef>[number];
      const threadsOf = (refs: ReadonlyArray<CheckpointRefEntry>) => [
        ...new Set(refs.map((ref) => ownerOf(ref.name)!)),
      ];
      // A thread reopened since the sweep selected it keeps its refs, so ask right before each
      // delete. One reopened after it gets them back from `afterDelete`.
      const deleteCheckpointRefBatch = Effect.fnUntraced(function* (
        refs: ReadonlyArray<CheckpointRefEntry>,
      ) {
        const expired = yield* stillExpired(threadsOf(refs));
        const deletable = refs.filter((ref) => expired.has(ownerOf(ref.name)!));
        if (deletable.length === 0) return 0;
        const staged: Array<{
          readonly threadId: string;
          readonly ref: string;
          readonly holdRef: string;
        }> = [];
        const commands: string[] = [];
        for (const ref of deletable) {
          const threadId = ownerOf(ref.name)!;
          const hold = holdFor(threadId, ref.name, ref.symref);
          if (hold !== null) {
            staged.push({ threadId, ref: ref.name, holdRef: hold.holdRef });
            if (hold.replace !== undefined) {
              commands.push(dropHoldCommand(hold.replace));
            }
            if (ref.symref === "") {
              commands.push(
                `update ${hold.holdRef}\0${ref.oid}\0\0delete ${ref.name}\0${ref.oid}\0`,
              );
            } else {
              const tagOid = yield* makeSymrefHoldTag(store, ref.oid, ref.symref);
              commands.push(
                `update ${hold.holdRef}\0${tagOid}\0\0symref-delete ${ref.name}\0${ref.symref}\0`,
              );
            }
          } else {
            commands.push(
              ref.symref === ""
                ? `delete ${ref.name}\0${ref.oid}\0`
                : `symref-delete ${ref.name}\0${ref.symref}\0`,
            );
          }
        }
        // The listed value guards each delete, so a checkpoint written again since stays.
        yield* git.execute({
          operation: "StorageCleanup.deleteCheckpointRefs",
          cwd: store,
          // A symbolic checkpoint is changed itself, never its branch/tag target.
          args: [
            ...gitDirArgs,
            "-c",
            "core.hooksPath=/dev/null",
            "update-ref",
            "--no-deref",
            "-z",
            "--stdin",
          ],
          stdin: commands.join(""),
        });
        const reopened = yield* afterDelete(deletable.length, staged);
        return deletable.filter((ref) => !reopened.has(ownerOf(ref.name)!)).length;
      });
      const streamRemainingCheckpointRefs = Effect.fnUntraced(function* (
        patterns: ReadonlyArray<string>,
      ) {
        const decoder = new TextDecoder();
        let pending = "";
        const matching: CheckpointRefEntry[] = [];
        const pushLine = (line: string) => {
          if (line !== "") matching.push(...ownedCheckpointRef(line));
        };
        const streamed = yield* processRunner.run({
          command: "git",
          args: ["-C", store, ...gitDirArgs, "for-each-ref", CHECKPOINT_REF_FORMAT, ...patterns],
          cwd: store,
          env: { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
          outputMode: "truncate",
          maxOutputBytes: 1,
          onStdoutChunk: (chunk) => {
            pending += decoder.decode(chunk, { stream: true });
            let newline = pending.indexOf("\n");
            while (newline !== -1) {
              pushLine(pending.slice(0, newline).replace(/\r$/, ""));
              pending = pending.slice(newline + 1);
              newline = pending.indexOf("\n");
            }
          },
        });
        pending += decoder.decode();
        if (pending !== "") pushLine(pending.replace(/\r$/, ""));
        if (streamed.code !== 0) {
          return yield* new GitCommandError({
            operation: "StorageCleanup.listCheckpointRefs",
            command: "git for-each-ref",
            cwd: store,
            detail: streamed.stderr.trim().split(/\r?\n/)[0]?.slice(0, 1000) || "command failed",
          });
        }
        for (let offset = 0; offset < matching.length; offset += CHECKPOINT_REFS_PER_PAGE) {
          yield* deleteCheckpointRefBatch(
            matching.slice(offset, offset + CHECKPOINT_REFS_PER_PAGE),
          );
        }
      });
      for (let start = 0; start < owned.length; start += CHECKPOINT_PREFIXES_PER_QUERY) {
        const patterns = owned
          .slice(start, start + CHECKPOINT_PREFIXES_PER_QUERY)
          .map((prefix) => prefix.slice(0, -1));
        // Each full page of valid refs is deleted before the next listing. If refs stayed behind
        // on a full page, `git for-each-ref --start-after` rejects patterns, so switch directly to
        // scoped line streaming for the rest of this chunk.
        while (true) {
          const result = yield* git.execute({
            operation: "StorageCleanup.listCheckpointRefs",
            cwd: store,
            args: [
              ...gitDirArgs,
              "for-each-ref",
              `--count=${CHECKPOINT_REFS_PER_PAGE}`,
              CHECKPOINT_REF_FORMAT,
              ...patterns,
            ],
            maxOutputBytes: 16 * 1024 * 1024,
          });
          if (result.stdoutTruncated) complete = false;
          const listed = result.stdout.split("\n").filter((line) => line !== "");
          if (listed.length === 0) break;
          const refs = listed.flatMap(ownedCheckpointRef);
          const deleted = refs.length > 0 ? yield* deleteCheckpointRefBatch(refs) : 0;
          if (result.stdoutTruncated || listed.length < CHECKPOINT_REFS_PER_PAGE) break;
          if (deleted < listed.length) {
            yield* streamRemainingCheckpointRefs(patterns);
            break;
          }
        }
      }
      return complete;
    },
  );
  const CHECKPOINT_ROW_BATCH_SIZE = 50;
  const expiredCheckpointThreads = (
    settledCutoff: string | null,
    nowIso: string,
    onlyThreadIds?: ReadonlyArray<string>,
  ) =>
    sql<{
      threadId: ThreadId;
      parentThreadId: ThreadId | null;
      deletedAt: string | null;
      trackForRestore: number;
      worktreePath: string | null;
      workspaceRoot: string | null;
      scopeId: string | null;
      cwd: string | null;
      repositoryScope: number | null;
    }>`
      WITH RECURSIVE expired_checkpoint_threads(thread_id) AS (
        SELECT t.thread_id FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NOT NULL
          OR (
            ${settledCutoff} IS NOT NULL
            AND t.updated_at < ${settledCutoff}
            AND json_valid(t.payload_json)
            AND (t.archived_at IS NOT NULL OR json_extract(t.payload_json, '$.settledAt') IS NOT NULL)
            AND json_extract(t.payload_json, '$.pinnedAt') IS NULL
            AND COALESCE(json_extract(t.payload_json, '$.snoozedUntil'), '') <= ${nowIso}
          )
      ),
      checkpoint_threads_in_use(thread_id) AS (
        SELECT thread_id FROM orchestration_v2_projection_threads
        WHERE thread_id NOT IN (SELECT thread_id FROM expired_checkpoint_threads)
        UNION
        SELECT thread_id FROM orchestration_v2_projection_runs
        WHERE status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
        UNION
        SELECT thread_id FROM orchestration_v2_effect_outbox
        WHERE status IN ('pending', 'running')
      ),
      -- A fork reads its ancestors' checkpoints, so a retained thread keeps them too.
      retained_checkpoint_threads(thread_id) AS MATERIALIZED (
        SELECT thread_id FROM checkpoint_threads_in_use
        UNION
        SELECT CASE WHEN json_valid(t.payload_json)
          THEN CASE WHEN json_extract(t.payload_json, '$.forkedFrom.type') = 'run'
            THEN json_extract(t.payload_json, '$.forkedFrom.threadId') END
          -- A damaged fork row no longer names its source, but the transfer that made the fork does.
          ELSE (
            SELECT transfer.source_thread_id
            FROM orchestration_v2_projection_context_transfers AS transfer
            WHERE transfer.type = 'fork' AND transfer.target_thread_id = t.thread_id
          ) END
        FROM orchestration_v2_projection_threads t
        JOIN retained_checkpoint_threads retained ON retained.thread_id = t.thread_id
      ),
      -- A live thread can reopen, and so get back the deleted fork ancestors it reads.
      live_checkpoint_ancestry(thread_id) AS MATERIALIZED (
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
        UNION
        SELECT CASE WHEN json_valid(t.payload_json)
          THEN CASE WHEN json_extract(t.payload_json, '$.forkedFrom.type') = 'run'
            THEN json_extract(t.payload_json, '$.forkedFrom.threadId') END
          ELSE (
            SELECT transfer.source_thread_id
            FROM orchestration_v2_projection_context_transfers AS transfer
            WHERE transfer.type = 'fork' AND transfer.target_thread_id = t.thread_id
          ) END
        FROM orchestration_v2_projection_threads t
        JOIN live_checkpoint_ancestry live ON live.thread_id = t.thread_id
      )
      SELECT t.thread_id AS "threadId", t.deleted_at AS "deletedAt",
        json_extract(t.payload_json, '$.lineage.parentThreadId') AS "parentThreadId",
        EXISTS (
          SELECT 1 FROM live_checkpoint_ancestry WHERE thread_id = t.thread_id
        ) AS "trackForRestore",
        json_extract(t.payload_json, '$.worktreePath') AS "worktreePath",
        p.workspace_root AS "workspaceRoot", s.scope_id AS "scopeId",
        json_extract(s.payload_json, '$.cwd') AS cwd,
        json_type(s.payload_json, '$.repositoryPath') = 'text' AS "repositoryScope"
      FROM orchestration_v2_projection_threads t
      LEFT JOIN projection_projects p ON p.project_id = t.project_id
      LEFT JOIN orchestration_v2_projection_checkpoint_scopes s
        ON s.thread_id = t.thread_id AND json_valid(s.payload_json)
      WHERE t.thread_id IN (SELECT thread_id FROM expired_checkpoint_threads)
        -- One unreadable row must not fail the sweep for every other expired thread.
        AND json_valid(t.payload_json)
        AND t.thread_id NOT IN (SELECT thread_id FROM retained_checkpoint_threads WHERE thread_id IS NOT NULL)
        AND ${
          onlyThreadIds === undefined
            ? sql`1 = 1`
            : sql`t.thread_id IN (SELECT value FROM json_each(${JSON.stringify(onlyThreadIds)}))`
        }
    `.pipe(NodeSqliteClient.readOnly);
  const gitDirsUnder: (directory: string) => Effect.Effect<string[], PlatformError.PlatformError> =
    Effect.fn("StorageCleanup.gitDirsUnder")(function* (directory: string) {
      const found: string[] = [];
      for (const entry of yield* fs
        .readDirectory(directory)
        .pipe(Effect.orElseSucceed((): string[] => []))) {
        const child = path.join(directory, entry);
        const info = yield* fs.stat(child).pipe(Effect.orElseSucceed(() => null));
        if (info?.type !== "Directory") continue;
        if (
          (yield* fs.exists(path.join(child, "HEAD"))) &&
          (yield* fs.exists(path.join(child, "objects")))
        ) {
          found.push(
            yield* fs.realPath(child),
            ...(yield* gitDirsUnder(path.join(child, "modules"))),
          );
        } else {
          found.push(...(yield* gitDirsUnder(child)));
        }
      }
      return found;
    });
  // Git never prunes a promisor pack, even once no ref reaches it. When a partial clone's shadow
  // holds no checkpoint, its packs lose that mark so `gc` can, except one written within the day
  // by a capture that may not have published its ref yet.
  const releasePromisorPacks = Effect.fn("StorageCleanup.releasePromisorPacks")(function* (
    repoDir: string,
    now: number,
  ) {
    const gitDirArgs = CheckpointShadowRepo.gitDirArgs(repoDir);
    const partial = yield* git.execute({
      operation: "StorageCleanup.maintainCheckpointRepository",
      cwd: repoDir,
      args: [...gitDirArgs, "config", "--get", "extensions.partialclone"],
      allowNonZeroExit: true,
    });
    if (partial.exitCode !== 0) return;
    const packDir = path.join(repoDir, "objects", "pack");
    const marks = (yield* fs.readDirectory(packDir)).filter((entry) => entry.endsWith(".promisor"));
    if (marks.length === 0) return;
    const refs = yield* git.execute({
      operation: "StorageCleanup.maintainCheckpointRepository",
      cwd: repoDir,
      args: [...gitDirArgs, "for-each-ref", "--count=1", "--format=%(refname)"],
    });
    if (refs.stdout.trim() !== "") return;
    for (const mark of marks) {
      const file = path.join(packDir, mark);
      const { mtime } = yield* fs.stat(file);
      if (Option.exists(mtime, (time) => time.getTime() < now - DAY_MS))
        yield* fs.remove(file, { force: true });
    }
  });
  const cleanStaleTempPacks = Effect.fn("StorageCleanup.cleanStaleTempPacks")(function* (
    repoDir: string,
    now: number,
  ) {
    const objectsDir = path.join(repoDir, "objects");
    for (const [directory, pattern] of [
      [objectsDir, /^\.t3-pack-/],
      [path.join(objectsDir, "pack"), /^tmp_(?:pack|idx|rev|bitmap)_/],
    ] as const) {
      const entries = yield* fs
        .readDirectory(directory)
        .pipe(Effect.orElseSucceed((): string[] => []));
      for (const entry of entries.filter((name) => pattern.test(name))) {
        const target = path.join(directory, entry);
        const info = yield* fs.lstat(target).pipe(Effect.orElseSucceed(() => null));
        if (info === null || !Option.exists(info.mtime, (time) => time.getTime() < now - HOUR_MS))
          continue;
        yield* fs
          .remove(target, { recursive: true, force: true })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("stale checkpoint temp pack removal failed", { cause }),
            ),
          );
      }
    }
  });
  const checkpointHoldLookupRoots = () =>
    sql<{ readonly cwd: string }>`
      SELECT DISTINCT cwd FROM (
        SELECT workspace_root AS cwd FROM projection_projects WHERE workspace_root IS NOT NULL
        UNION
        SELECT json_extract(payload_json, '$.worktreePath') AS cwd
        FROM orchestration_v2_projection_threads
        WHERE json_valid(payload_json) AND json_extract(payload_json, '$.worktreePath') IS NOT NULL
        UNION
        SELECT json_extract(payload_json, '$.cwd') AS cwd
        FROM orchestration_v2_projection_checkpoint_scopes
        WHERE json_valid(payload_json) AND json_extract(payload_json, '$.cwd') IS NOT NULL
      )
    `.pipe(NodeSqliteClient.readOnly);
  const cleanCheckpointRefs = Effect.fn("StorageCleanup.cleanCheckpointRefs")(function* (
    settledAfterDays: number | null,
    now: number,
  ) {
    const settledCutoff =
      settledAfterDays === null
        ? null
        : DateTime.formatIso(DateTime.makeUnsafe(now - settledAfterDays * DAY_MS));
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(now));
    const candidates = yield* expiredCheckpointThreads(settledCutoff, nowIso);
    const ownerByThread = new Map<string, (typeof candidates)[number]>(
      candidates.map((row) => [row.threadId, row]),
    );
    const ownerByScope = new Map<string, Owner>();
    const scopeIdByPrefix = new Map<string, string>();
    const stillExpired = (threadIds: ReadonlyArray<string>) =>
      expiredCheckpointThreads(settledCutoff, nowIso, threadIds).pipe(
        Effect.map(
          (rows) =>
            new Set<string>(
              rows
                .filter((row) => ownerByThread.get(row.threadId)?.deletedAt === row.deletedAt)
                .map((row) => row.threadId),
            ),
        ),
      );
    const checkpointReposRealDir = yield* fs.realPath(config.checkpointReposDir).pipe(
      Effect.catch(() =>
        fs.realPath(path.dirname(config.checkpointReposDir)).pipe(
          Effect.map((parent) => path.join(parent, path.basename(config.checkpointReposDir))),
          Effect.orElseSucceed(() => path.resolve(config.checkpointReposDir)),
        ),
      ),
    );
    const homeKey = Hex.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(checkpointReposRealDir)),
    ).slice(0, 16);
    const holdPrefix = `${CHECKPOINT_HOLD_PREFIX}/${homeKey}/`;
    const symrefHoldPrefix = `${CHECKPOINT_SYMREF_HOLD_PREFIX}/${homeKey}/`;
    const encodeHoldRef = (threadId: string, ref: string, symref: string) =>
      `${symref === "" ? holdPrefix : symrefHoldPrefix}${Base64Url.encode(threadId)}/${ref.slice("refs/t3/".length)}`;
    const parseHoldRef = (
      prefix: string,
      line: string,
      isSymref: boolean,
    ): HeldCheckpointRef | null => {
      const [holdRef = "", oid = "", symref = ""] = line.split("\0");
      if (!holdRef.startsWith(prefix)) return null;
      const rest = holdRef.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash <= 0 || slash === rest.length - 1) return null;
      const threadId = Base64Url.decodeString(rest.slice(0, slash));
      if (Result.isFailure(threadId)) return null;
      const target = isSymref ? symref.replace(/\r$/, "") : "";
      if (isSymref && target === "") return null;
      return {
        holdRef,
        threadId: threadId.success,
        ref: `refs/t3/${rest.slice(slash + 1)}`,
        oid,
        symref: target,
      };
    };
    const listHeldCheckpointRefs = Effect.fnUntraced(function* (
      store: string,
      threadIds?: ReadonlySet<string>,
    ) {
      if (!(yield* fs.exists(path.join(store, "HEAD")))) return [] as HeldCheckpointRef[];
      const gitDirArgs = CheckpointShadowRepo.gitDirArgs(store);
      const holds: HeldCheckpointRef[] = [];
      for (const [prefix, format, isSymref] of [
        [holdPrefix, "--format=%(refname)%00%(objectname)", false],
        [symrefHoldPrefix, "--format=%(refname)%00%(objectname)%00%(contents:lines=1)", true],
      ] as const) {
        const patterns =
          threadIds === undefined
            ? [prefix.slice(0, -1)]
            : [...threadIds].map((threadId) => `${prefix}${Base64Url.encode(threadId)}`);
        for (let start = 0; start < patterns.length; start += CHECKPOINT_PREFIXES_PER_QUERY) {
          const result = yield* git.execute({
            operation: "StorageCleanup.listHeldCheckpointRefs",
            cwd: store,
            args: [
              ...gitDirArgs,
              "for-each-ref",
              format,
              ...patterns.slice(start, start + CHECKPOINT_PREFIXES_PER_QUERY),
            ],
            maxOutputBytes: 64 * 1024 * 1024,
          });
          for (const line of result.stdout.split("\n")) {
            if (line === "") continue;
            const parsed = parseHoldRef(prefix, line, isSymref);
            if (parsed !== null) holds.push(parsed);
          }
        }
      }
      return holds;
    });
    const incompleteRestores = new Set<string>();
    const heldStores = new Set<string>();
    const stagedInSweep = new Set<string>();
    let refCount = 0;
    const restoreHoldsInStore = Effect.fnUntraced(function* (
      store: string,
      holds: ReadonlyArray<HeldCheckpointRef>,
    ) {
      if (holds.length === 0) return;
      const remaining = yield* restoreHeldCheckpointRefs(store, holds).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("checkpoint ref restore failed", { cause }).pipe(Effect.as(holds)),
        ),
      );
      const remainingSet = new Set(remaining.map((hold) => hold.holdRef));
      for (const hold of holds) {
        if (!remainingSet.has(hold.holdRef) && stagedInSweep.delete(`${store}\0${hold.holdRef}`)) {
          refCount -= 1;
        }
      }
      if (remaining.length > 0) incompleteRestores.add(store);
    });
    const prefixesByThread = new Map<string, Set<string>>();
    // Only live threads reopen, and with them the deleted fork ancestors they read, so the sweep
    // keeps track of the refs it deleted for those alone.
    const reopenable = new Set<string>();
    const targets = new Map<string, Set<string>>();
    // A scope's rows are the only record of its ref prefix, so they go only once a complete
    // listing of the repository holding its refs has been cleaned. Git answers from an enclosing
    // repository when a nested one is gone, so that repository must be the checkout rooted at
    // the scope's cwd or, for a thread worktree that no longer exists, at the project's.
    const checkouts = new Map<string, Array<{ scopeId: string; removedWorktree: string | null }>>();
    const scopesByCommonDir = new Map<string, Set<string>>();
    const repositoryPrefixes = new Map<string, string>();
    const cleanedScopeIds = new Set<string>();
    for (const row of candidates) {
      if (row.trackForRestore === 1) reopenable.add(row.threadId);
      // Refs belong to threads this database deleted, archived or settled, never to ones it has no
      // row for: another T3 home can own refs in the same Git repository.
      const prefixes =
        prefixesByThread.get(row.threadId) ??
        new Set([`refs/t3/checkpoints/${Base64Url.encode(row.threadId)}/turn/`]);
      if (row.scopeId !== null) {
        const prefix = (yield* checkpointRefForScopeOrdinal({
          scopeId: CheckpointScopeId.make(row.scopeId),
          ordinalWithinScope: 0,
        })).slice(0, -1);
        if (row.repositoryScope) repositoryPrefixes.set(prefix, row.scopeId);
        prefixes.add(prefix);
        scopeIdByPrefix.set(prefix, row.scopeId);
        ownerByScope.set(row.scopeId, row);
        if (row.cwd !== null && !isWslSharePath(row.cwd)) {
          const scopeCwd = path.resolve(row.cwd);
          const own = checkouts.get(scopeCwd) ?? [];
          own.push({ scopeId: row.scopeId, removedWorktree: null });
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
            shared.push({ scopeId: row.scopeId, removedWorktree: scopeCwd });
            checkouts.set(root, shared);
          }
        }
      }
      prefixesByThread.set(row.threadId, prefixes);
      // A worktree may already be gone; its refs live in the shared repository.
      for (const cwd of [row.cwd, row.worktreePath, row.workspaceRoot]) {
        if (cwd === null || isWslSharePath(cwd)) continue;
        const key = path.resolve(cwd);
        targets.set(key, (targets.get(key) ?? new Set<string>()).add(row.threadId));
      }
    }
    const resolveCommonDir = Effect.fnUntraced(function* (cwd: string) {
      if (!(yield* fs.exists(cwd))) return null;
      const result = yield* git.execute({
        operation: "StorageCleanup.checkpointRepository",
        cwd,
        args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        allowNonZeroExit: true,
      });
      if (result.exitCode !== 0) return null;
      return yield* fs.realPath(result.stdout.trim());
    });
    const repositories = new Map<string, Set<string>>();
    const allCommonDirs = new Set<string>();
    for (const [cwd, threadIds] of targets) {
      yield* Effect.gen(function* () {
        const commonDir = yield* resolveCommonDir(cwd);
        if (commonDir === null) return;
        allCommonDirs.add(commonDir);
        const repository = repositories.get(commonDir) ?? new Set<string>();
        for (const threadId of threadIds) repository.add(threadId);
        repositories.set(commonDir, repository);
        const scopes = checkouts.get(cwd);
        if (scopes === undefined) return;
        const root = yield* git.execute({
          operation: "StorageCleanup.checkpointCheckoutRoot",
          cwd,
          args: ["rev-parse", "--path-format=absolute", "--show-toplevel"],
          allowNonZeroExit: true,
        });
        if (root.exitCode !== 0 || root.stdoutTruncated) return;
        if ((yield* fs.realPath(root.stdout.trim())) !== (yield* fs.realPath(cwd))) return;
        const scopeIds = scopesByCommonDir.get(commonDir) ?? new Set<string>();
        scopesByCommonDir.set(commonDir, scopeIds);
        for (const { scopeId, removedWorktree } of scopes) {
          if (removedWorktree === null || !(yield* fs.exists(removedWorktree)))
            scopeIds.add(scopeId);
        }
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("checkpoint repository inspection failed", { cause }),
        ),
      );
    }
    for (const row of yield* checkpointHoldLookupRoots()) {
      if (isWslSharePath(row.cwd)) continue;
      const key = path.resolve(row.cwd);
      if (targets.has(key)) continue;
      yield* Effect.gen(function* () {
        const commonDir = yield* resolveCommonDir(key);
        if (commonDir !== null) allCommonDirs.add(commonDir);
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("checkpoint repository inspection failed", { cause }),
        ),
      );
    }
    const gitDirsForCommonDir = Effect.fnUntraced(function* (commonDir: string) {
      // Git keeps the submodules a linked worktree initializes under that worktree's own Git dir.
      const submodules = [
        ...(yield* gitDirsUnder(path.join(commonDir, "modules"))),
        ...(yield* Effect.forEach(
          yield* fs
            .readDirectory(path.join(commonDir, "worktrees"))
            .pipe(Effect.orElseSucceed((): string[] => [])),
          (worktree) => gitDirsUnder(path.join(commonDir, "worktrees", worktree, "modules")),
        )).flat(),
      ];
      return [commonDir, ...submodules];
    });
    const shadows = (yield* fs
      .readDirectory(config.checkpointReposDir)
      .pipe(Effect.orElseSucceed((): string[] => [])))
      .filter((entry) => entry.endsWith(".git"))
      .map((entry) => path.join(config.checkpointReposDir, entry));
    const discoveredStores = new Set<string>(shadows);
    const gitDirsByCommonDir = new Map<string, ReadonlyArray<string>>();
    for (const commonDir of allCommonDirs) {
      yield* Effect.gen(function* () {
        const dirs = yield* gitDirsForCommonDir(commonDir);
        gitDirsByCommonDir.set(commonDir, dirs);
        for (const gitDir of dirs) discoveredStores.add(gitDir);
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("checkpoint repository inspection failed", { cause }),
        ),
      );
    }
    const priorHoldsByStore = new Map<string, ReadonlyArray<HeldCheckpointRef>>();
    for (const store of discoveredStores) {
      yield* Effect.gen(function* () {
        const holds = yield* listHeldCheckpointRefs(store);
        if (holds.length === 0) return;
        heldStores.add(store);
        priorHoldsByStore.set(store, holds);
      }).pipe(
        Effect.catch((cause) => {
          incompleteRestores.add(store);
          return Effect.logWarning("checkpoint ref restore failed", { cause });
        }),
      );
    }
    const priorHoldByStoreRef = new Map<string, HeldCheckpointRef>();
    if (priorHoldsByStore.size > 0) {
      const priorThreadIds = [
        ...new Set([...priorHoldsByStore.values()].flat().map((hold) => hold.threadId)),
      ];
      const expired = yield* stillExpired(priorThreadIds);
      for (const [store, holds] of priorHoldsByStore) {
        const retry = holds.filter((hold) => !expired.has(hold.threadId));
        for (const hold of holds) {
          if (expired.has(hold.threadId)) priorHoldByStoreRef.set(`${store}\0${hold.ref}`, hold);
        }
        yield* restoreHoldsInStore(store, retry);
      }
    }
    const availableScopes = new Set([...scopesByCommonDir.values()].flatMap((ids) => [...ids]));
    const ownersOf = Effect.fnUntraced(function* (threadIds: ReadonlySet<string>) {
      const owners = new Map<string, string>();
      if (threadIds.size === 0) return owners;
      for (const threadId of yield* stillExpired([...threadIds])) {
        for (const prefix of prefixesByThread.get(threadId) ?? []) {
          const repositoryScope = repositoryPrefixes.get(prefix);
          if (repositoryScope === undefined || availableScopes.has(repositoryScope))
            owners.set(prefix, threadId);
        }
      }
      return owners;
    });
    const pruneStore = Effect.fnUntraced(function* (
      store: string,
      owners: ReadonlyMap<string, string>,
      foundScopes: Set<string>,
    ) {
      yield* CheckpointCaptureIndex.removeForScopes(
        fs,
        path,
        config.checkpointScratchDir,
        store,
        new Set(owners.keys()),
      );
      return yield* deleteScopedCheckpointRefs(
        store,
        owners,
        scopeIdByPrefix,
        stillExpired,
        (threadId, ref, symref) => {
          const scopeId = scopeIdByPrefix.get(ref.slice(0, ref.lastIndexOf("/") + 1));
          if (scopeId !== undefined) foundScopes.add(scopeId);
          if (!reopenable.has(threadId) || !ref.startsWith("refs/t3/")) return null;
          const holdRef = encodeHoldRef(threadId, ref, symref);
          const existing = priorHoldByStoreRef.get(`${store}\0${ref}`);
          return existing !== undefined && existing.holdRef !== holdRef
            ? { holdRef, replace: existing }
            : { holdRef };
        },
        Effect.fnUntraced(function* (deletedCount, staged) {
          refCount += deletedCount;
          if (staged.length === 0) return new Set<string>();
          heldStores.add(store);
          const threadIds = new Set<string>();
          for (const item of staged) {
            priorHoldByStoreRef.delete(`${store}\0${item.ref}`);
            stagedInSweep.add(`${store}\0${item.holdRef}`);
            threadIds.add(item.threadId);
          }
          const expired = yield* stillExpired([...threadIds]);
          const reopened = new Set([...threadIds].filter((threadId) => !expired.has(threadId)));
          if (reopened.size === 0) return reopened;
          for (const heldStore of heldStores) {
            const holds = yield* listHeldCheckpointRefs(heldStore, reopened).pipe(
              Effect.catch((cause) => {
                incompleteRestores.add(heldStore);
                return Effect.logWarning("checkpoint ref restore failed", { cause }).pipe(
                  Effect.as([] as HeldCheckpointRef[]),
                );
              }),
            );
            yield* restoreHoldsInStore(heldStore, holds);
          }
          return reopened;
        }),
      );
    });
    const visited = new Set<string>();
    for (const [commonDir, threadIds] of repositories) {
      yield* Effect.gen(function* () {
        const owners = yield* ownersOf(threadIds);
        if (owners.size === 0) return;
        const gitDirs =
          gitDirsByCommonDir.get(commonDir) ?? (yield* gitDirsForCommonDir(commonDir));
        const foundScopes = new Set(scopesByCommonDir.get(commonDir));
        let complete = true;
        for (const gitDir of gitDirs) {
          const shadow = yield* CheckpointShadowRepo.shadowRepoFor(
            digest,
            path,
            config.checkpointReposDir,
            gitDir,
          );
          visited.add(shadow.repoDir);
          const stores = (yield* fs.exists(path.join(shadow.repoDir, "HEAD")))
            ? [gitDir, shadow.repoDir]
            : [gitDir];
          for (const store of stores) {
            if (!(yield* pruneStore(store, owners, foundScopes))) complete = false;
          }
        }
        if (complete) {
          for (const scopeId of foundScopes) cleanedScopeIds.add(scopeId);
        }
      }).pipe(
        (effect) =>
          withOwnerLocks(
            [...threadIds].map((id) => ownerByThread.get(id)!),
            effect,
          ),
        Effect.catch((cause) => Effect.logWarning("checkpoint ref cleanup failed", { cause })),
      );
    }
    // Shadows of moved or deleted repositories, and of submodules in a removed linked worktree,
    // are reachable only from here. They and every expired thread belong to this T3 home alone.
    const owners = yield* ownersOf(new Set(prefixesByThread.keys()));
    for (const repoDir of shadows) {
      if (owners.size === 0 || visited.has(repoDir)) continue;
      yield* Effect.gen(function* () {
        if (yield* fs.exists(path.join(repoDir, "HEAD"))) {
          const foundScopes = new Set<string>();
          if (
            yield* withOwnerLocks(
              [...ownerByThread.values()],
              pruneStore(repoDir, owners, foundScopes),
            )
          ) {
            for (const scopeId of foundScopes) cleanedScopeIds.add(scopeId);
          }
        }
      }).pipe(
        Effect.catch((cause) => Effect.logWarning("checkpoint ref cleanup failed", { cause })),
      );
    }
    const settled = yield* Effect.gen(function* () {
      if (heldStores.size === 0) return true;
      const holdsByStore = new Map<string, ReadonlyArray<HeldCheckpointRef>>();
      const threadIds = new Set<string>();
      for (const store of heldStores) {
        const holds = yield* listHeldCheckpointRefs(store).pipe(
          Effect.catch((cause) => {
            incompleteRestores.add(store);
            return Effect.logWarning("checkpoint ref restore failed", { cause }).pipe(
              Effect.as([] as HeldCheckpointRef[]),
            );
          }),
        );
        if (holds.length === 0) continue;
        holdsByStore.set(store, holds);
        for (const hold of holds) threadIds.add(hold.threadId);
      }
      if (threadIds.size === 0) return true;
      const expired = yield* stillExpired([...threadIds]);
      for (const [store, holds] of holdsByStore) {
        const toRestore = holds.filter((hold) => !expired.has(hold.threadId));
        const toDrop = holds.filter((hold) => expired.has(hold.threadId));
        yield* restoreHoldsInStore(store, toRestore);
        if (toDrop.length > 0) {
          const remaining = yield* dropHeldCheckpointRefs(store, toDrop).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("checkpoint ref cleanup failed", { cause }).pipe(Effect.as(toDrop)),
            ),
          );
          if (remaining.length > 0) incompleteRestores.add(store);
        }
      }
      return true;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("checkpoint ref restore failed", { cause }).pipe(Effect.as(false)),
      ),
    );
    if (refCount > 0)
      yield* Effect.logInfo("storage cleanup removed checkpoint refs", { refCount });
    if (!settled) return;
    // A settled fork can reopen and still needs its deleted ancestors' checkpoint rows.
    if (cleanedScopeIds.size > 0) {
      const owners = [...cleanedScopeIds].map((scope) => ownerByScope.get(scope)!);
      const stillDeleted = (table: string) => sql`EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads t
        WHERE t.thread_id = ${sql(table)}.thread_id AND t.deleted_at IS NOT NULL
      )`;
      yield* withOwnerLocks(
        owners,
        Effect.gen(function* () {
          const current = yield* expiredCheckpointThreads(
            null,
            nowIso,
            owners.map((owner) => owner.threadId),
          );
          const cleaned = current.flatMap((row) =>
            row.scopeId !== null &&
            cleanedScopeIds.has(row.scopeId) &&
            ownerByThread.get(row.threadId)?.deletedAt === row.deletedAt
              ? [row.scopeId]
              : [],
          );
          for (let start = 0; start < cleaned.length; start += CHECKPOINT_ROW_BATCH_SIZE) {
            const batch = cleaned.slice(start, start + CHECKPOINT_ROW_BATCH_SIZE);
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`
                  DELETE FROM orchestration_v2_projection_checkpoints
                  WHERE ${sql.in("scope_id", batch)}
                    AND ${stillDeleted("orchestration_v2_projection_checkpoints")}
                `;
                yield* sql`
                  DELETE FROM orchestration_v2_projection_checkpoint_scopes
                  WHERE ${sql.in("scope_id", batch)}
                    AND ${stillDeleted("orchestration_v2_projection_checkpoint_scopes")}
                `;
              }),
            );
            yield* Effect.yieldNow;
          }
        }),
      );
    }
    for (const repoDir of shadows) {
      if (incompleteRestores.has(repoDir)) continue;
      yield* Effect.gen(function* () {
        yield* releasePromisorPacks(repoDir, now);
        yield* cleanStaleTempPacks(repoDir, now);
        yield* git.execute({
          operation: "StorageCleanup.maintainCheckpointRepository",
          cwd: repoDir,
          args: [
            ...CheckpointShadowRepo.gitDirArgs(repoDir),
            "-c",
            `gc.auto=${FETCHED_OBJECTS_LOOSE_LIMIT}`,
            "-c",
            "gc.autoDetach=false",
            "gc",
            "--auto",
            "--quiet",
          ],
          timeoutMs: 10 * 60_000,
        });
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("checkpoint repository maintenance failed", { cause }),
        ),
      );
    }
  });
  const projectRoots = Effect.suspend(() => projectStore.listShells()).pipe(
    Effect.map(
      (projects) =>
        new Set(
          projects.map((project) => project.workspaceRoot).filter((root) => !isWslSharePath(root)),
        ),
    ),
  );
  // Agents' Git runs without auto maintenance too, and no single server fetch is sure to run.
  const packProjects = Effect.fn("StorageCleanup.packProjects")(function* () {
    for (const cwd of yield* projectRoots) yield* git.repackAfterFetch(cwd);
  });
  // Git keeps a branch's config section when it cannot lock the config to delete it, and other
  // tools delete refs alone, so sections of deleted branches pile up in the shared config.
  const cleanStaleBranchConfig = Effect.fn("StorageCleanup.cleanStaleBranchConfig")(function* () {
    for (const cwd of yield* projectRoots) {
      yield* Effect.gen(function* () {
        if (!(yield* fs.exists(cwd))) return;
        const run = (args: ReadonlyArray<string>) =>
          git.execute({
            operation: "StorageCleanup.staleBranchConfig",
            cwd,
            args,
            allowNonZeroExit: true,
            maxOutputBytes: BRANCH_LIST_MAX_OUTPUT_BYTES,
          });
        const listed = yield* run(["config", "--local", "-z", "--get-regexp", "^branch\\."]);
        if (listed.exitCode !== 0) return;
        const configured = new Map<string, string[]>();
        for (const entry of listed.stdout.split("\0")) {
          const key = entry.split("\n", 1)[0] ?? "";
          // `branch.<name>.<key>`: the name may hold dots, the key cannot.
          const end = key.lastIndexOf(".");
          if (end <= "branch.".length) continue;
          const name = key.slice("branch.".length, end);
          configured.set(name, [...(configured.get(name) ?? []), entry]);
        }
        const heads = yield* run(["for-each-ref", "--format=%(refname)", "refs/heads/"]);
        if (heads.exitCode !== 0) return;
        for (const ref of heads.stdout.split("\n"))
          configured.delete(ref.slice("refs/heads/".length));
        let removed = 0;
        for (const [branch, entries] of configured) {
          if (yield* git.removeStaleBranchConfig({ cwd, branch, entries })) removed++;
        }
        if (removed > 0)
          yield* Effect.logInfo("storage cleanup removed stale branch config", { removed });
      }).pipe(
        Effect.catch((cause) => Effect.logWarning("stale branch config cleanup failed", { cause })),
      );
    }
  });
  // Only deleted threads' worktrees wait on session stops: any stop while one waits, or a stop inside one kept for another reason.
  // A deletion stays pending until a sweep that started after it finishes.
  let deletedWorktreeWaits = true;
  let keptDeletedWorktrees: ReadonlyArray<string> = [];
  let deletions = 0;
  let sweptDeletions = 0;
  let lastSubagentPruneAt = 0;
  // The last published entries, untruncated and without the subagent rule, so a deletions sweep can
  // carry the kept ones forward and a finished pass can restate its result.
  let lastSweep: {
    readonly trigger: StorageCleanupReport["trigger"];
    readonly startedAtMs: number;
    readonly entries: ReadonlyArray<StorageCleanupReportEntry>;
  } | null = null;
  const publishReport = Effect.fn("StorageCleanup.publishReport")(function* (
    trigger: StorageCleanupReport["trigger"],
    startedAtMs: number,
    entries: StorageCleanupReportEntry[],
  ) {
    const counts = { removed: 0, kept: 0, failed: 0 };
    let bytesFreed = 0;
    for (const entry of entries) {
      counts[entry.outcome]++;
      bytesFreed += entry.bytesFreed ?? (entry.outcome === "kept" ? 0 : (entry.bytes ?? 0));
    }
    const priority = (entry: StorageCleanupReportEntry) =>
      entry.outcome === "failed"
        ? 0
        : entry.outcome === "removed" || entry.bytesFreed !== undefined
          ? 1
          : entry.kind === "worktree" && entry.threadId === null
            ? 2
            : 3;
    const latestReport: StorageCleanupReport = {
      trigger,
      startedAt: DateTime.formatIso(DateTime.makeUnsafe(startedAtMs)),
      finishedAt: DateTime.formatIso(yield* DateTime.now),
      entries: entries.sort((a, b) => priority(a) - priority(b)).slice(0, REPORT_ENTRY_LIMIT),
      counts,
      bytesFreed,
      omittedCount: Math.max(0, entries.length - REPORT_ENTRY_LIMIT),
    };
    yield* SubscriptionRef.set(reportRef, latestReport);
    return latestReport;
  });

  // Subagent chat deletion runs in its own fiber so a pass that lasts hours never holds up the
  // sweep (worktree cleanup and the other rules). At most one pass exists; a request that
  // arrives while one is active is dropped, and the next hourly sweep asks again.
  const subagentPassActive = yield* TxRef.make(false);
  const subagentPassRequests = yield* Queue.dropping<void>(1);
  const requestSubagentPass = Effect.gen(function* () {
    const claimed = yield* TxRef.get(subagentPassActive).pipe(
      Effect.flatMap((active) =>
        active ? Effect.succeed(false) : TxRef.set(subagentPassActive, true).pipe(Effect.as(true)),
      ),
      Effect.tx,
    );
    if (!claimed) return;
    Object.assign(subagentPrune, {
      running: true,
      deleted: 0,
      failed: 0,
      stopped: false,
      error: null,
    });
    yield* Queue.offer(subagentPassRequests, undefined);
  });
  const runSubagentPass = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const days = (yield* settingsService.getSettings).storageCleanup.subagentChatsAfterDays;
    if (days !== null) yield* pruneSubagentChats(days, now);
  }).pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) =>
        Effect.logWarning("subagent chat cleanup failed", { cause }).pipe(
          Effect.andThen(
            Effect.sync(() => {
              subagentPrune.error = cleanupFailureReason({ message: Cause.pretty(cause) });
            }),
          ),
        ),
    ),
    Effect.ensuring(
      Effect.gen(function* () {
        subagentPrune.running = false;
        subagentPrune.ran = true;
        yield* TxRef.set(subagentPassActive, false).pipe(Effect.tx);
        if (lastSweep !== null)
          yield* publishReport(lastSweep.trigger, lastSweep.startedAtMs, [
            ...lastSweep.entries,
            subagentChatsEntry(),
          ]);
      }),
    ),
  );
  const sweep = Effect.fn("StorageCleanup.sweep")(function* (
    trigger: StorageCleanupReport["trigger"],
    scope: SweepScope,
  ) {
    const deletionsAtStart = deletions;
    const now = yield* Clock.currentTimeMillis;
    const serverSettings = yield* settingsService.getSettings;
    const settings = serverSettings.storageCleanup;
    const entries: StorageCleanupReportEntry[] = [];
    if (scope === "full") {
      yield* cleanCheckpointRefs(settings.checkpointRefsSettledAfterDays, now).pipe(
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
      trigger,
      scope,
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
          return { waiting: true, kept: [], examined: [] };
        }),
      ),
    );
    deletedWorktreeWaits = deletedWorktrees.waiting;
    keptDeletedWorktrees = deletedWorktrees.kept;
    sweptDeletions = deletionsAtStart;
    if (scope === "deletions") {
      // Kept rows still describe the disk. Removals and failures belong to the run that made them,
      // so the totals cover this pass alone, and a path it examined is restated by this pass.
      const examined = new Set([
        ...deletedWorktrees.examined,
        ...entries.map((entry) => entry.path),
      ]);
      lastSweep = {
        trigger,
        startedAtMs: now,
        entries: [
          ...(lastSweep?.entries ?? []).filter(
            (entry) =>
              entry.outcome === "kept" && (entry.kind !== "worktree" || !examined.has(entry.path)),
          ),
          ...entries,
        ],
      };
      return yield* publishReport(trigger, now, [
        ...lastSweep.entries,
        ...(settings.subagentChatsAfterDays === null ? [] : [subagentChatsEntry()]),
      ]);
    }
    yield* cleanStaleBranchConfig().pipe(
      Effect.catch((cause) => Effect.logWarning("stale branch config cleanup failed", { cause })),
    );
    yield* packProjects().pipe(
      Effect.catch((cause) => Effect.logWarning("project repack scheduling failed", { cause })),
    );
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
    lastSweep = { trigger, startedAtMs: now, entries: [...entries] };
    // Deletions sweeps never start a pass, so only the hourly cadence or a manual run does.
    // The pass runs in its own fiber; this sweep reports where it stands and moves on.
    if (settings.subagentChatsAfterDays !== null) {
      if (trigger === "manual" || now - lastSubagentPruneAt >= SUBAGENT_PRUNE_INTERVAL_MS) {
        lastSubagentPruneAt = now;
        yield* requestSubagentPass;
      }
      entries.push(subagentChatsEntry());
    }
    return yield* publishReport(trigger, now, entries);
  });
  const pendingScope = yield* Ref.make<SweepScope | null>(null);
  const worker = yield* makeDrainableWorker(
    (completion: Deferred.Deferred<StorageCleanupReport, ServerSettingsError> | undefined) =>
      (completion === undefined
        ? Ref.getAndSet(pendingScope, null).pipe(
            Effect.flatMap((scope) => sweep("automatic", scope ?? "full")),
          )
        : sweep("manual", "full")
      ).pipe(
        Effect.exit,
        Effect.flatMap((exit) =>
          completion === undefined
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
  // At most one automatic sweep waits; a full request outranks a deletions one.
  const requestSweep = (scope: SweepScope) =>
    Ref.modify(pendingScope, (pending): readonly [boolean, SweepScope] => [
      pending === null,
      pending === "full" ? pending : scope,
    ]).pipe(Effect.flatMap((idle) => (idle ? worker.enqueue(undefined) : Effect.void)));
  const runNow = Effect.gen(function* () {
    const completion = yield* Deferred.make<StorageCleanupReport, ServerSettingsError>();
    yield* worker.enqueue(completion);
    return yield* Deferred.await(completion);
  });

  const start = Effect.fn("StorageCleanup.start")(function* () {
    const changes = yield* settingsService.subscribeChanges;
    const events = engine.streamReactorEvents("lifecycle");
    let lastSettings = yield* settingsService.getSettings.pipe(Effect.orDie);
    // Only a sweep requests a pass, and sweeps wait for activation, so this loop needs no gate of
    // its own. It still joins the parked work, so shutdown stops a pass before it saves restart state.
    const passFiber = yield* Effect.forkScoped(
      withoutParentSpan(
        Queue.take(subagentPassRequests).pipe(Effect.andThen(runSubagentPass), Effect.forever),
      ),
    );
    const parkedWork = yield* ParkedWork;
    if (parkedWork !== undefined) yield* FiberSet.add(parkedWork, passFiber);
    yield* forkParked(
      requestSweep("full").pipe(Effect.repeat(Schedule.spaced("1 hour")), Effect.asVoid),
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
        return requestSweep("full");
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
        if (!anyWorktreePolicy(lastSettings, (rules) => rules.worktreeOnDelete)) return Effect.void;
        return event.type === "provider-session.updated" && event.payload.status === "error"
          ? providerSessions
              .isLive(event.payload.id)
              .pipe(Effect.flatMap((live) => (live ? Effect.void : requestSweep("deletions"))))
          : requestSweep("deletions");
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
    drain: worker.drain.pipe(
      Effect.andThen(
        TxRef.get(subagentPassActive).pipe(
          Effect.flatMap((active) => (active ? Effect.txRetry : Effect.void)),
          Effect.tx,
        ),
      ),
    ),
  });
});

export const layer = Layer.effect(StorageCleanup, make);
