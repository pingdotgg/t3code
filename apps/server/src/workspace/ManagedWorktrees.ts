// oxlint-disable effecttsgo/node-builtin-import -- NodeFSP.rmdir refuses non-empty directories and makeTreeWritable takes NodeFS.promises
import * as NodeFSP from "node:fs/promises";
import {
  CommandId,
  ManagedWorktreeError,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ProviderSessionJson,
  type ProjectId,
  ProviderSessionId,
  ThreadId,
  ThreadWorkspaceRevision,
  WorkspaceCheckoutIdentity,
  WorkspaceRevisionId,
  isOrchestrationV2WorkActive,
  type ManagedWorktreeGroup,
  type ManagedWorktreeResult,
  type ManagedWorktreesListInput,
  type ManagedWorktreesRemoveInput,
  type ManagedWorktreesRestoreInput,
  type OrchestrationV2ThreadProjection,
  type ResidualWorktree,
  type ResidualWorktreesListResult,
  type ResidualWorktreesRemoveInput,
  type TerminalSummary,
  type WorktreeKeepWhen,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { isMainOrMasterBranch } from "@t3tools/shared/git";
import { routineSpan } from "@t3tools/shared/observability";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { makeTreeWritable } from "../vcs/worktreeContentsWorker.ts";
import { makeWorktreeFileInspection } from "../vcs/worktreeFileInspection.ts";
import { removeLinkedWorktree } from "../vcs/worktreeRemoval.ts";
import {
  makeHasGitDirectory,
  isGeneratedWorkspaceContainer,
  isFilesystemRoot,
  managedWorktreesDirectories,
} from "../worktreesDirectory.ts";
import * as WorkspaceRepositoryResolver from "./WorkspaceRepositoryResolver.ts";
import { withCheckpointRestoreReservation, withWorkspaceLeases } from "./workspaceLease.ts";
import { sameDirectoryIdentity } from "./directoryIdentity.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import {
  residualDirectoryPaths,
  residualDirectoryBytes,
  residualNestedRepositories,
} from "./residualDirectories.ts";

const SavedResource = Schema.Struct({
  identity: WorkspaceCheckoutIdentity,
  branch: Schema.NullOr(Schema.String),
  commit: Schema.String,
  ref: Schema.String,
  removed: Schema.Boolean,
  restoredIdentity: Schema.optional(WorkspaceCheckoutIdentity),
});
const Snapshot = Schema.Struct({
  id: Schema.String,
  threads: Schema.Array(
    Schema.Struct({
      id: ThreadId,
      workspace: Schema.optional(ThreadWorkspaceRevision),
      restoredWorkspace: Schema.optional(ThreadWorkspaceRevision),
    }),
  ),
  resources: Schema.Array(SavedResource),
});
type Snapshot = typeof Snapshot.Type;
type CleanupThread = OrchestrationV2AppThreadJson;
const snapshotJson = Schema.fromJsonString(Snapshot);
const decodeSnapshot = Schema.decodeEffect(snapshotJson);
const SNAPSHOT_GROUP_BATCH_SIZE = 500;
const decodeThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJson),
);
const decodeSession = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJson),
);
const isManagedWorktreeError = Schema.is(ManagedWorktreeError);
const failure = (cause: unknown) =>
  isManagedWorktreeError(cause)
    ? cause
    : new ManagedWorktreeError({
        detail: cause instanceof Error ? cause.message : "Worktree operation failed.",
        cause,
      });

/** `threadIds` narrows the expensive per-group inspection to the given threads. */
export type ManagedWorktreesListOptions = ManagedWorktreesListInput & {
  readonly threadIds?: ReadonlySet<ThreadId>;
  /** Automatic cleanup already proved nothing can be removed; skip worktree git inspection. */
  readonly skipBlockedInspection?: boolean;
  /** Resolves each thread's local-file retention rule during automatic cleanup listing. */
  readonly resolveKeepWhen?: (projectId: ProjectId) => WorktreeKeepWhen;
};

const resolveGroupKeepWhen = (
  group: { readonly threads: ReadonlyArray<CleanupThread> },
  resolveKeepWhen: ManagedWorktreesListOptions["resolveKeepWhen"],
): WorktreeKeepWhen | undefined => {
  if (!resolveKeepWhen) return undefined;
  const activeThreads = group.threads.filter((thread) => thread.deletedAt === null);
  const candidates = activeThreads.length > 0 ? activeThreads : group.threads;
  if (candidates.length === 0) return undefined;
  const policies = candidates.map((thread) => resolveKeepWhen(thread.projectId));
  if (policies.includes("any-local-files")) return "any-local-files";
  if (policies.includes("uncommitted-changes")) return "uncommitted-changes";
  return "tracked-changes";
};

export class ManagedWorktrees extends Context.Service<
  ManagedWorktrees,
  {
    readonly list: (
      input: ManagedWorktreesListOptions,
    ) => Effect.Effect<ReadonlyArray<ManagedWorktreeGroup>, ManagedWorktreeError>;
    readonly remove: (
      input: ManagedWorktreesRemoveInput,
      options?: {
        readonly beforeRemove: Effect.Effect<void, ManagedWorktreeError>;
        readonly releaseIdleSessions: boolean;
        readonly keepWhen: WorktreeKeepWhen;
      },
    ) => Effect.Effect<ReadonlyArray<ManagedWorktreeResult>, ManagedWorktreeError>;
    readonly restore: (
      input: ManagedWorktreesRestoreInput,
    ) => Effect.Effect<void, ManagedWorktreeError>;
    readonly listResiduals: Effect.Effect<ResidualWorktreesListResult, ManagedWorktreeError>;
    readonly removeResiduals: (
      input: ResidualWorktreesRemoveInput,
    ) => Effect.Effect<ReadonlyArray<ManagedWorktreeResult>, ManagedWorktreeError>;
  }
>()("t3/workspace/ManagedWorktrees") {}

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const repoMetadataLocks = yield* KeyedLock.make<string>();
  const containerCleanupLocks = yield* KeyedLock.make<string>();
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const hasGitDirectory = yield* makeHasGitDirectory;
  const path = yield* Path.Path;
  const digester = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const fingerprint = (value: unknown) =>
    digester
      .digest(Digest.sha256, new TextEncoder().encode(JSON.stringify(value)))
      .pipe(Effect.map(Hex.encode), Effect.orDie);
  const git = yield* GitVcsDriver.GitVcsDriver;
  const resolver = yield* WorkspaceRepositoryResolver.WorkspaceRepositoryResolver;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const terminals = yield* TerminalManager.TerminalManager;
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const home = yield* HostProcess.HomeDirectory;
  const workingDirectory = yield* HostProcess.WorkingDirectory;
  const contains = (root: string, target: string) => {
    const relative = path.relative(root, target);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  };
  const cleanUntrackedCheckout = (checkoutRoot: string) =>
    git
      .execute({
        operation: "ManagedWorktrees.cleanUntracked",
        cwd: checkoutRoot,
        args: ["clean", "-ffdx"],
      })
      .pipe(
        Effect.catch((firstError) =>
          Effect.gen(function* () {
            const listed = yield* git
              .execute({
                operation: "ManagedWorktrees.listUntrackedForChmod",
                cwd: checkoutRoot,
                args: ["status", "--porcelain=v1", "-z", "--ignored", "--untracked-files=normal"],
                allowNonZeroExit: true,
                maxOutputBytes: 16 * 1024 * 1024,
              })
              .pipe(Effect.option);
            if (
              Option.isNone(listed) ||
              listed.value.exitCode !== 0 ||
              listed.value.stdoutTruncated
            ) {
              return yield* firstError;
            }
            const resolvedRoot = path.resolve(checkoutRoot);
            const entries = listed.value.stdout.split("\0");
            const targets: string[] = [];
            for (let index = 0; index < entries.length; index += 1) {
              const entry = entries[index]!;
              if (entry.length < 4) continue;
              const status = entry.slice(0, 2);
              if (
                status[0] === "R" ||
                status[0] === "C" ||
                status[1] === "R" ||
                status[1] === "C"
              ) {
                index += 1;
                continue;
              }
              if (status !== "??" && status !== "!!") continue;
              const target = path.resolve(resolvedRoot, entry.slice(3));
              if (target !== resolvedRoot && contains(resolvedRoot, target)) {
                targets.push(target);
              }
            }
            if (targets.length === 0) {
              return yield* firstError;
            }
            yield* Effect.tryPromise({
              try: async () => {
                for (const target of targets) {
                  await makeTreeWritable(NodeFSP, target);
                }
              },
              catch: () => firstError,
            });
            return yield* git.execute({
              operation: "ManagedWorktrees.cleanUntracked",
              cwd: checkoutRoot,
              args: ["clean", "-ffdx"],
            });
          }),
        ),
      );
  const canonical = (target: string) =>
    fs.realPath(target).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(path.resolve(target)),
      ),
    );
  const makeCanonicalCache = () => {
    const cache = new Map<string, string>();
    return (target: string) => {
      const cached = cache.get(target);
      if (cached !== undefined) return Effect.succeed(cached);
      return canonical(target).pipe(
        Effect.tap((resolved) =>
          Effect.sync(() => {
            cache.set(target, resolved);
          }),
        ),
      );
    };
  };
  const roots = Effect.fn("ManagedWorktrees.roots")(function* (
    resolveCanonical: typeof canonical = canonical,
  ) {
    return (yield* Effect.forEach(
      managedWorktreesDirectories(yield* settings.getSettings, config.worktreesDir, path, home),
      resolveCanonical,
    )).filter((root) => !isFilesystemRoot(root, path));
  });
  const save = Effect.fn("ManagedWorktrees.save")(function* (snapshot: Snapshot) {
    const payload = yield* Schema.encodeEffect(snapshotJson)(snapshot);
    yield* sql`INSERT INTO managed_worktree_snapshots (group_id, payload_json) VALUES (${snapshot.id}, ${payload}) ON CONFLICT(group_id) DO UPDATE SET payload_json = excluded.payload_json`;
  });
  const snapshots = Effect.fn("ManagedWorktrees.snapshots")(function* (
    groupIds?: ReadonlySet<string>,
  ) {
    if (groupIds === undefined) {
      const rows = yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM managed_worktree_snapshots`.pipe(NodeSqliteClient.readOnly);
      return yield* Effect.forEach(rows, (row) => decodeSnapshot(row.payload_json));
    }
    if (groupIds.size === 0) return [];
    const ids = [...groupIds];
    const results: Snapshot[] = [];
    for (let start = 0; start < ids.length; start += SNAPSHOT_GROUP_BATCH_SIZE) {
      const batch = ids.slice(start, start + SNAPSHOT_GROUP_BATCH_SIZE);
      const rows = yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM managed_worktree_snapshots WHERE ${sql.in("group_id", batch)}`.pipe(
        NodeSqliteClient.readOnly,
      );
      const decoded = yield* Effect.forEach(rows, (row) => decodeSnapshot(row.payload_json));
      results.push(...decoded);
    }
    return results;
  });
  const findSnapshotByGroupId = Effect.fn("ManagedWorktrees.findSnapshotByGroupId")(function* (
    groupId: string,
  ) {
    const rows = yield* sql<{
      payload_json: string;
    }>`SELECT payload_json FROM managed_worktree_snapshots WHERE group_id = ${groupId} LIMIT 1`.pipe(
      NodeSqliteClient.readOnly,
    );
    const row = rows[0];
    return row === undefined ? undefined : yield* decodeSnapshot(row.payload_json);
  });
  const findSnapshotForThread = Effect.fn("ManagedWorktrees.findSnapshotForThread")(function* (
    threadId: ThreadId,
  ) {
    const rows = yield* sql<{
      payload_json: string;
    }>`
      SELECT payload_json
      FROM managed_worktree_snapshots
      WHERE instr(payload_json, json_quote(${threadId})) > 0
        AND CASE
          WHEN json_valid(payload_json) THEN
            CASE
              WHEN json_type(payload_json, '$.threads') = 'array' THEN
                EXISTS (
                  SELECT 1
                  FROM json_each(payload_json, '$.threads')
                  WHERE type = 'object' AND json_extract(value, '$.id') = ${threadId}
                )
              ELSE 0
            END
          ELSE 0
        END
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly);
    const row = rows[0];
    return row === undefined ? undefined : yield* decodeSnapshot(row.payload_json);
  });
  const readThreads = Effect.fn("ManagedWorktrees.readThreads")(function* (
    includeProjectThreads = false,
  ) {
    const rows = yield* sql<{
      payload_json: string;
    }>`SELECT payload_json FROM orchestration_v2_projection_threads ${includeProjectThreads ? sql`` : sql`WHERE json_extract(payload_json, '$.worktreePath') IS NOT NULL OR json_extract(payload_json, '$.workspace') IS NOT NULL`}`.pipe(
      NodeSqliteClient.readOnly,
    );
    return yield* Effect.forEach(rows, (row) => decodeThread(row.payload_json));
  });
  const threadPaths = (thread: CleanupThread) =>
    thread.workspace
      ? thread.workspace.resources.map((resource) => resource.checkoutRoot)
      : thread.worktreePath
        ? [thread.worktreePath]
        : [];
  const inventoryWithThreads = Effect.fn("ManagedWorktrees.inventory")(function* (
    include?: (group: { threads: CleanupThread[]; paths: string[] }) => boolean,
  ) {
    const threads = yield* readThreads();
    const threadEntries = threads
      .map((thread) => ({ thread, paths: threadPaths(thread) }))
      .filter((entry) => entry.paths.length > 0);
    const uniqueRawPaths = [...new Set(threadEntries.flatMap((entry) => entry.paths))];
    const resolved = yield* Effect.forEach(uniqueRawPaths, canonical, { concurrency: 16 });
    const byRawPath = new Map(uniqueRawPaths.map((raw, index) => [raw, resolved[index]!]));
    for (const entry of threadEntries) {
      entry.paths = entry.paths.map((raw) => byRawPath.get(raw)!);
    }
    const uniquePaths = [...new Set(threadEntries.flatMap((entry) => entry.paths))];
    if (uniquePaths.length === 0) {
      return { groups: [], threads };
    }
    const parent = Array.from({ length: uniquePaths.length }, (_, index) => index);
    const rank = new Int32Array(uniquePaths.length);
    const find = (node: number): number => {
      let root = node;
      while (parent[root] !== root) {
        root = parent[root]!;
      }
      let current = node;
      while (parent[current] !== root) {
        const next = parent[current]!;
        parent[current] = root;
        current = next;
      }
      return root;
    };
    const union = (left: number, right: number) => {
      const rootLeft = find(left);
      const rootRight = find(right);
      if (rootLeft === rootRight) return;
      if (rank[rootLeft]! < rank[rootRight]!) {
        parent[rootLeft] = rootRight;
      } else if (rank[rootLeft]! > rank[rootRight]!) {
        parent[rootRight] = rootLeft;
      } else {
        parent[rootRight] = rootLeft;
        rank[rootLeft] = rank[rootLeft]! + 1;
      }
    };
    const pathToIndex = new Map<string, number>();
    for (let idx = 0; idx < uniquePaths.length; idx += 1) {
      pathToIndex.set(uniquePaths[idx]!, idx);
    }
    for (const entry of threadEntries) {
      const firstIdx = pathToIndex.get(entry.paths[0]!)!;
      for (let i = 1; i < entry.paths.length; i += 1) {
        union(firstIdx, pathToIndex.get(entry.paths[i]!)!);
      }
    }
    for (let idx = 0; idx < uniquePaths.length; idx += 1) {
      const target = uniquePaths[idx]!;
      let cur = target;
      while (true) {
        const parentDir = path.dirname(cur);
        if (parentDir === cur) break;
        const ancIdx = pathToIndex.get(parentDir);
        if (ancIdx !== undefined && contains(uniquePaths[ancIdx]!, target)) {
          union(idx, ancIdx);
          break;
        }
        cur = parentDir;
      }
    }
    const grouped = new Map<number, { threads: CleanupThread[]; paths: string[] }>();
    for (let idx = 0; idx < uniquePaths.length; idx += 1) {
      const root = find(idx);
      let group = grouped.get(root);
      if (group === undefined) {
        group = { threads: [], paths: [] };
        grouped.set(root, group);
      }
      group.paths.push(uniquePaths[idx]!);
    }
    for (const entry of threadEntries) {
      const root = find(pathToIndex.get(entry.paths[0]!)!);
      grouped.get(root)!.threads.push(entry.thread);
    }
    const rawGroups = [...grouped.values()]
      .filter((group) => !include || include(group))
      .map((group) => ({
        threads: group.threads.sort((left, right) => left.id.localeCompare(right.id)),
        paths: group.paths.sort(),
      }));
    const groups = yield* Effect.forEach(
      rawGroups,
      (group) => fingerprint(group.paths).pipe(Effect.map((id) => ({ id, ...group }))),
      { concurrency: 16 },
    );
    return { groups, threads };
  });
  const inventory = () => inventoryWithThreads().pipe(Effect.map((result) => result.groups));
  type Group = Effect.Success<ReturnType<typeof inventory>>[number];
  interface IdleSnapshot {
    readonly serverDirectory: string;
    readonly activeTerminalCwds: ReadonlyArray<string>;
    readonly liveSessionCwds: ReadonlyArray<string>;
    readonly busyThreadIds: ReadonlySet<string>;
    readonly pendingRestoreThreadIds: ReadonlySet<string>;
    readonly pendingBackgroundTaskThreadIds: ReadonlySet<string>;
  }
  // One read-only snapshot per listing pass: `inspect` runs for every group, so the live queries
  // below must not be repeated per group. Removal and recovery re-check with `assertIdle` instead.
  const loadIdleSnapshot = Effect.fn("ManagedWorktrees.loadIdleSnapshot")(function* (
    resolveCanonical: typeof canonical,
    threads: ReadonlyArray<CleanupThread>,
    targetThreadIds?: ReadonlySet<string>,
  ) {
    const serverDirectory = yield* canonical(workingDirectory);
    const openTerminals = yield* terminals.listMetadata;
    const activeTerminalCwds = yield* Effect.forEach(
      openTerminals.filter(
        (terminal) => terminal.status === "starting" || terminal.status === "running",
      ),
      (terminal) =>
        Effect.forEach(
          [terminal.cwd, ...(terminal.worktreePath ? [terminal.worktreePath] : [])],
          resolveCanonical,
        ),
    );
    const sessionRows = yield* sql<{
      provider_session_id: string;
      payload_json: string;
    }>`SELECT provider_session_id, payload_json FROM orchestration_v2_projection_provider_sessions WHERE status != 'stopped'`.pipe(
      NodeSqliteClient.readOnly,
    );
    const liveSessionCwds: string[] = [];
    for (const row of sessionRows) {
      // A dead row can linger corrupted; only a live session's cwd affects the listing.
      if (!(yield* sessions.isLive(ProviderSessionId.make(row.provider_session_id)))) continue;
      const session = yield* decodeSession(row.payload_json);
      liveSessionCwds.push(yield* resolveCanonical(session.cwd));
    }
    const busyRows = yield* sql<{
      thread_id: string;
    }>`SELECT DISTINCT thread_id FROM orchestration_v2_projection_runs WHERE status IN ${sql.in(["queued", "preparing", "starting", "running", "waiting"])}`.pipe(
      NodeSqliteClient.readOnly,
    );
    const pendingRequests = yield* sql<{
      thread_id: string;
    }>`SELECT DISTINCT thread_id FROM orchestration_v2_projection_runtime_requests WHERE status = 'pending'`.pipe(
      NodeSqliteClient.readOnly,
    );
    const restoring = yield* sql<{
      thread_id: string;
    }>`SELECT DISTINCT thread_id FROM workspace_restores WHERE stage != 'complete'`.pipe(
      NodeSqliteClient.readOnly,
    );
    const busyThreadIds = new Set([...busyRows, ...pendingRequests].map((row) => row.thread_id));
    const pendingBackgroundTaskThreadIds = new Set<string>();
    for (const thread of threads) {
      if (thread.deletedAt !== null) continue;
      if (
        thread.pullRequests?.some(
          (link) => link.watch !== undefined && link.source !== "stack-dismissed",
        )
      )
        pendingBackgroundTaskThreadIds.add(thread.id);
    }
    // One indexed query finds the few threads whose projected background work is still open;
    // only those are confirmed through the projection store instead of per thread.
    const backgroundCandidates = yield* sql<{
      thread_id: string;
    }>`
      SELECT thread_id FROM orchestration_v2_projection_provider_threads
      WHERE thread_id IS NOT NULL
        AND CASE WHEN json_valid(payload_json)
          THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
          ELSE 0 END
      UNION
      SELECT i.thread_id FROM orchestration_v2_projection_turn_items i
      LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = i.run_id
      WHERE i.type IN ('command_execution', 'dynamic_tool', 'subagent')
        AND i.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
        AND (i.run_id IS NULL OR r.status <> 'rolled_back')
      UNION
      -- Pinned: without SQLite stats the planner scans every turn item instead of owed subagents.
      SELECT task.thread_id FROM orchestration_v2_projection_subagents task
        INDEXED BY orchestration_v2_projection_subagents_owed_delivery_idx
      CROSS JOIN orchestration_v2_projection_runs r ON r.run_id = task.run_id
      CROSS JOIN orchestration_v2_projection_turn_items i
        INDEXED BY orchestration_v2_projection_turn_items_node_ordinal_idx
        ON i.node_id = task.subagent_id
        AND i.thread_id = task.thread_id AND i.type = 'subagent'
      WHERE task.status IN ('completed', 'interrupted', 'failed', 'cancelled')
        AND r.status <> 'rolled_back'
        AND task.completion_delivery_state IN ('claimed', 'pending')
        AND task.origin = 'app_owned'
        AND i.status IN ('completed', 'interrupted', 'failed', 'cancelled')
        AND CASE WHEN json_valid(r.payload_json)
          THEN json_extract(r.payload_json, '$.delegatedCompletion.disposition') END = 'open'
        AND CASE WHEN json_valid(r.payload_json)
          THEN json_extract(r.payload_json, '$.delegatedCompletion.delivery.messageId') END IS NOT NULL
    `.pipe(NodeSqliteClient.readOnly);
    const threadsById = new Map<string, CleanupThread>(
      threads.map((thread): [string, CleanupThread] => [thread.id, thread]),
    );
    for (const row of backgroundCandidates) {
      if (targetThreadIds !== undefined && !targetThreadIds.has(row.thread_id)) continue;
      const thread = threadsById.get(row.thread_id);
      if (!thread || thread.deletedAt !== null) continue;
      if (busyThreadIds.has(row.thread_id) || pendingBackgroundTaskThreadIds.has(row.thread_id))
        continue;
      const shell = yield* projections.getThreadShell(ThreadId.make(row.thread_id));
      if ((shell?.pendingBackgroundTasks?.length ?? 0) > 0)
        pendingBackgroundTaskThreadIds.add(row.thread_id);
    }
    return {
      serverDirectory,
      activeTerminalCwds: activeTerminalCwds.flat(),
      liveSessionCwds,
      busyThreadIds,
      pendingRestoreThreadIds: new Set(restoring.map((row) => row.thread_id)),
      pendingBackgroundTaskThreadIds,
    };
  });
  const owedDelegatedTaskIds = (
    projection: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents">,
  ): ReadonlySet<string> => {
    const openDeliveryRunIds = new Set(
      projection.runs
        .filter(
          (run) =>
            run.status !== "rolled_back" &&
            run.delegatedCompletion?.disposition === "open" &&
            run.delegatedCompletion.delivery != null,
        )
        .map((run) => run.id),
    );
    if (openDeliveryRunIds.size === 0) return new Set();
    const subagents = projection.subagents ?? [];
    const activeChildThreadIds = new Set(
      subagents
        .filter(
          (subagent) =>
            subagent.childThreadId !== null && isOrchestrationV2WorkActive(subagent.status),
        )
        .map((subagent) => subagent.childThreadId),
    );
    return new Set(
      subagents
        .filter(
          (task) =>
            task.origin === "app_owned" &&
            task.runId !== null &&
            openDeliveryRunIds.has(task.runId) &&
            (task.status === "completed" ||
              task.status === "interrupted" ||
              task.status === "failed" ||
              task.status === "cancelled") &&
            (task.completionDelivery?.state === "claimed" ||
              task.completionDelivery?.state === "pending") &&
            (task.childThreadId === null || !activeChildThreadIds.has(task.childThreadId)),
        )
        .map((task) => String(task.id)),
    );
  };
  const idleBlockReason = Effect.fn("ManagedWorktrees.idleBlockReason", {
    attributes: routineSpan,
  })(function* (
    group: Group,
    options?: {
      readonly releaseIdleSessions?: boolean | undefined;
      readonly allowOwedDelegatedCompletion?: boolean | undefined;
    },
  ) {
    const releaseIdleSessions = options?.releaseIdleSessions === true;
    const allowOwedDelegatedCompletion = options?.allowOwedDelegatedCompletion === true;
    const serverDirectory = yield* canonical(workingDirectory);
    if (group.paths.some((root) => contains(root, serverDirectory)))
      return "This worktree hosts the running T3 server.";
    for (const thread of group.threads) {
      if (thread.deletedAt !== null) continue;
      const projection = yield* projections.getThreadRecords(
        thread.id,
        allowOwedDelegatedCompletion
          ? ["runs", "runtimeRequests", "subagents"]
          : ["runs", "runtimeRequests"],
      );
      if (
        projection.runs.some((run) =>
          ["queued", "preparing", "starting", "running", "waiting"].includes(run.status),
        ) ||
        projection.runtimeRequests.some((request) => request.status === "pending")
      )
        return `${thread.title}: stop the task and cancel queued messages first.`;
      const shell = yield* projections.getThreadShell(thread.id);
      const pendingTasks = shell?.pendingBackgroundTasks ?? [];
      // Restoring a cleaned worktree is required before an owed delegated completion can be dispatched.
      const exemptTaskIds =
        allowOwedDelegatedCompletion && pendingTasks.length > 0
          ? owedDelegatedTaskIds(projection)
          : undefined;
      if (
        pendingTasks.some((task) => !(task.kind === "subagent" && exemptTaskIds?.has(task.taskId)))
      )
        return `${thread.title}: background tasks are still running.`;
    }
    const state = yield* Ref.make<ReadonlyArray<TerminalSummary>>([]);
    const open = yield* Effect.acquireUseRelease(
      terminals.subscribeMetadata((event) =>
        event.type === "snapshot" ? Ref.set(state, event.terminals) : Effect.void,
      ),
      () => Ref.get(state),
      (stop) => Effect.sync(stop),
    );
    for (const terminal of open) {
      const cwds = yield* Effect.forEach(
        [terminal.cwd, ...(terminal.worktreePath ? [terminal.worktreePath] : [])],
        canonical,
      );
      if (
        ["starting", "running"].includes(terminal.status) &&
        group.paths.some((root) => cwds.some((cwd) => contains(root, cwd)))
      )
        return "Close this group's terminals before cleanup or recovery.";
    }
    const rows = yield* sql<{
      payload_json: string;
    }>`SELECT payload_json FROM orchestration_v2_projection_provider_sessions WHERE status != 'stopped'`.pipe(
      NodeSqliteClient.readOnly,
    );
    for (const row of rows) {
      const session = yield* decodeSession(row.payload_json);
      const cwd = yield* canonical(session.cwd);
      if (group.paths.some((root) => contains(root, cwd)) && (yield* sessions.isLive(session.id))) {
        if (releaseIdleSessions) {
          yield* sessions.releaseIfIdle(session.id);
          if (!(yield* sessions.isLive(session.id))) continue;
        }
        return "A provider session is still using this worktree.";
      }
    }
    for (const thread of group.threads) {
      const pending =
        yield* sql`SELECT 1 FROM workspace_restores WHERE thread_id = ${thread.id} AND stage != 'complete' LIMIT 1`;
      if (pending.length > 0) return "Finish group recovery before cleaning these worktrees.";
    }
    return null;
  });
  const assertIdle = Effect.fn("ManagedWorktrees.assertIdle")(function* (
    group: Group,
    options?: {
      readonly releaseIdleSessions?: boolean | undefined;
      readonly allowOwedDelegatedCompletion?: boolean | undefined;
    },
  ) {
    const blocked = yield* idleBlockReason(group, options);
    if (blocked !== null) return yield* new ManagedWorktreeError({ detail: blocked });
  });
  // Read-only precheck for listing; returning a reason avoids recording expected busy states as failed trace spans.
  const idleBlockReasonFromSnapshot = (
    group: Group,
    snapshot: IdleSnapshot,
    options?: { readonly ignorePendingBackgroundTasks?: boolean | undefined },
  ): string | null => {
    if (group.paths.some((root) => contains(root, snapshot.serverDirectory)))
      return "This worktree hosts the running T3 server.";
    for (const thread of group.threads) {
      if (thread.deletedAt !== null) continue;
      if (snapshot.busyThreadIds.has(thread.id))
        return `${thread.title}: stop the task and cancel queued messages first.`;
      if (
        !options?.ignorePendingBackgroundTasks &&
        snapshot.pendingBackgroundTaskThreadIds.has(thread.id)
      )
        return `${thread.title}: background tasks are still running.`;
    }
    if (group.paths.some((root) => snapshot.activeTerminalCwds.some((cwd) => contains(root, cwd))))
      return "Close this group's terminals before cleanup or recovery.";
    if (group.paths.some((root) => snapshot.liveSessionCwds.some((cwd) => contains(root, cwd))))
      return "A provider session is still using this worktree.";
    if (group.threads.some((thread) => snapshot.pendingRestoreThreadIds.has(thread.id)))
      return "Finish group recovery before cleaning these worktrees.";
    return null;
  };
  const loadCommitRefs = Effect.fn("ManagedWorktrees.loadCommitRefs")(function* (
    commonDir: string,
  ) {
    if (!(yield* fs.exists(commonDir).pipe(Effect.orElseSucceed(() => false)))) {
      return undefined;
    }
    const output = yield* git
      .execute({
        operation: "ManagedWorktrees.inspectRecoveryRefs",
        cwd: commonDir,
        args: [
          "--git-dir",
          commonDir,
          "for-each-ref",
          "--format=%(refname)%00%(objecttype)%00%(*objecttype)",
          "refs/heads",
          "refs/t3/worktree-cleanup",
        ],
      })
      .pipe(Effect.option);
    if (Option.isNone(output) || output.value.stdoutTruncated) {
      return undefined;
    }
    const refs = new Set<string>();
    for (const line of output.value.stdout.split(/\r?\n/)) {
      if (!line) continue;
      const [refName, objectType, peeledObjectType] = line.split("\0");
      if (refName && (objectType === "commit" || peeledObjectType === "commit")) {
        refs.add(refName);
      }
    }
    return refs as ReadonlySet<string>;
  });
  const inspectionContext = Effect.fn("ManagedWorktrees.inspectionContext")(function* (options?: {
    readonly threads?: ReadonlyArray<CleanupThread>;
    readonly targetGroupIds?: ReadonlySet<string>;
    readonly targetThreadIds?: ReadonlySet<string>;
    readonly targetPaths?: ReadonlyArray<string>;
    readonly registrationTargets?: {
      readonly threads: ReadonlyArray<CleanupThread>;
      readonly paths: ReadonlyArray<string>;
    };
  }) {
    const resolveCanonical = makeCanonicalCache();
    const projectRows = yield* projects.list({ includeDeleted: true });
    const projectRawSources = (project: (typeof projectRows)[number]) => [
      project.workspaceRoot,
      ...(project.workspaceConfig?.roots.map((root) => root.sourcePath) ?? []),
    ];
    const projectPaths = yield* Effect.forEach(
      projectRows.flatMap((entry) => (entry.deletedAt === null ? projectRawSources(entry) : [])),
      resolveCanonical,
    );
    const historyRows = yield* sql<{
      readonly thread_id: string;
      readonly checkout_path: string | null;
      readonly invalid: number;
    }>`
      SELECT DISTINCT
        s.thread_id,
        CASE
          WHEN json_valid(s.payload_json) IS NOT 1 THEN NULL
          WHEN json_type(s.payload_json) IS NOT 'object' THEN NULL
          WHEN json_type(s.payload_json, '$.workspace') = 'object' THEN
            CASE
              WHEN json_type(s.payload_json, '$.workspace.resources') IS NOT 'array' THEN NULL
              WHEN r.type IS NOT 'object' THEN NULL
              WHEN json_type(r.value, '$.checkoutRoot') IS NOT 'text' THEN NULL
              ELSE NULLIF(json_extract(r.value, '$.checkoutRoot'), '')
            END
          WHEN json_type(s.payload_json, '$.workspace') IS NULL THEN
            CASE
              WHEN json_type(s.payload_json, '$.cwd') IS NOT 'text' THEN NULL
              ELSE NULLIF(json_extract(s.payload_json, '$.cwd'), '')
            END
          ELSE NULL
        END AS checkout_path,
        CASE
          WHEN json_valid(s.payload_json) IS NOT 1 THEN 1
          WHEN json_type(s.payload_json) IS NOT 'object' THEN 1
          WHEN json_type(s.payload_json, '$.workspace') IS NOT NULL
            AND json_type(s.payload_json, '$.workspace') IS NOT 'object' THEN 1
          WHEN json_type(s.payload_json, '$.workspace') = 'object'
            AND json_type(s.payload_json, '$.workspace.resources') IS NOT 'array' THEN 1
          WHEN json_type(s.payload_json, '$.workspace') = 'object'
            AND json_array_length(s.payload_json, '$.workspace.resources') = 0 THEN 1
          WHEN r.type IS NOT NULL AND r.type IS NOT 'object' THEN 1
          WHEN r.type = 'object'
            AND (
              json_type(r.value, '$.checkoutRoot') IS NOT 'text'
              OR trim(json_extract(r.value, '$.checkoutRoot')) = ''
            ) THEN 1
          WHEN json_type(s.payload_json, '$.workspace') IS NULL
            AND json_type(s.payload_json, '$.cwd') IS NOT NULL
            AND json_type(s.payload_json, '$.cwd') IS NOT 'text' THEN 1
          ELSE 0
        END AS invalid
      FROM orchestration_v2_projection_checkpoint_scopes s
      JOIN orchestration_v2_projection_threads t ON t.thread_id = s.thread_id
      LEFT JOIN json_each(
        CASE
          WHEN json_valid(s.payload_json) IS NOT 1 THEN '[]'
          WHEN json_type(s.payload_json) IS NOT 'object' THEN '[]'
          WHEN json_type(s.payload_json, '$.workspace') IS NOT 'object' THEN '[]'
          WHEN json_type(s.payload_json, '$.workspace.resources') IS NOT 'array' THEN '[]'
          ELSE json_extract(s.payload_json, '$.workspace.resources')
        END
      ) r
      WHERE t.deleted_at IS NULL
    `.pipe(NodeSqliteClient.readOnly);
    if (historyRows.some((row) => row.invalid !== 0)) {
      return yield* new ManagedWorktreeError({
        detail: "Invalid checkpoint scope payload.",
      });
    }
    const uniquePaths = [
      ...new Set(
        historyRows
          .map((row) => row.checkout_path)
          .filter(
            (checkoutPath): checkoutPath is string =>
              checkoutPath !== null && checkoutPath.length > 0,
          ),
      ),
    ];
    const canonicalPaths = yield* Effect.forEach(uniquePaths, resolveCanonical, {
      concurrency: 16,
    });
    const canonicalByRawPath = new Map(
      uniquePaths.map((rawPath, index) => [rawPath, canonicalPaths[index]!] as const),
    );
    const scopePathsByThread = new Map<string, Set<string>>();
    for (const row of historyRows) {
      if (row.checkout_path === null || row.checkout_path.length === 0) continue;
      let paths = scopePathsByThread.get(row.thread_id);
      if (paths === undefined) {
        paths = new Set();
        scopePathsByThread.set(row.thread_id, paths);
      }
      paths.add(canonicalByRawPath.get(row.checkout_path)!);
    }
    const scopes = Array.from(scopePathsByThread, ([threadId, paths]) => ({
      threadId,
      paths: [...paths],
    }));
    const threads = options?.threads ?? (yield* readThreads());
    const existsCache = new Map<string, boolean>();
    const existsCached = (targetPath: string) =>
      Effect.suspend(() => {
        const cached = existsCache.get(targetPath);
        if (cached !== undefined) return Effect.succeed(cached);
        return fs.exists(targetPath).pipe(
          Effect.tap((present) =>
            Effect.sync(() => {
              existsCache.set(targetPath, present);
            }),
          ),
        );
      });
    const threadRawSources = (thread: CleanupThread) => [
      ...(thread.workspace?.bindings.map((binding) => binding.sourcePathAtBind) ?? []),
      ...(thread.workspace?.resources.map((resource) =>
        path.basename(resource.identity.commonDir) === ".git"
          ? path.dirname(resource.identity.commonDir)
          : resource.identity.commonDir,
      ) ?? []),
    ];
    const collectAllRawSources = () => [
      ...new Set([...projectRows.flatMap(projectRawSources), ...threads.flatMap(threadRawSources)]),
    ];
    const registeredPaths = new Set<string>();
    let registrationsComplete = true;
    const matchPath =
      options?.targetPaths === undefined
        ? undefined
        : (() => {
            const targetPathSet = new Set(options.targetPaths);
            const targetContainers = [
              ...new Set(
                options.targetPaths
                  .map((checkout) => path.dirname(checkout))
                  .filter((parent) => isGeneratedWorkspaceContainer(path.basename(parent))),
              ),
            ];
            return (physical: string) =>
              targetPathSet.has(physical) ||
              targetContainers.some((container) => contains(container, physical));
          })();
    // Shares the enclosing ManagedWorktrees.inspectionContext span while scanning repository batches.
    const scanSources = Effect.fnUntraced(function* (
      rawSources: ReadonlyArray<string>,
      scanned: Set<string>,
    ) {
      const candidates = [
        ...new Set(
          yield* Effect.forEach([...new Set(rawSources)], resolveCanonical, { concurrency: 16 }),
        ),
      ].filter((source) => !scanned.has(source));
      if (candidates.length === 0) return;
      for (const source of candidates) {
        scanned.add(source);
      }
      const gitSources = yield* Effect.filter(candidates, hasGitDirectory, { concurrency: 8 });
      yield* Effect.forEach(
        gitSources,
        (source) =>
          Effect.gen(function* () {
            // `git worktree list` returns every worktree of the repository, so skip sources
            // already covered by an earlier repository scan in this same inspection pass.
            if (registeredPaths.has(source)) return;
            const entry = yield* git
              .listWorktreePaths(source, matchPath ? { matchPath } : undefined)
              .pipe(Effect.option);
            if (Option.isNone(entry)) {
              registrationsComplete = false;
              return;
            }
            for (const worktreePath of entry.value) {
              registeredPaths.add(worktreePath);
            }
          }),
        { concurrency: 4 },
      );
    });
    const scanned = new Set<string>();
    if (options?.registrationTargets !== undefined) {
      const targetProjectIds = new Set(
        options.registrationTargets.threads.map((thread) => thread.projectId),
      );
      const preferredRawSources = [
        ...new Set([
          ...projectRows
            .filter((project) => targetProjectIds.has(project.projectId))
            .flatMap(projectRawSources),
          ...options.registrationTargets.threads.flatMap(threadRawSources),
        ]),
      ];
      yield* scanSources(preferredRawSources, scanned);
      let hasUnregisteredExistingTarget = false;
      for (const checkout of options.registrationTargets.paths) {
        if (registeredPaths.has(checkout)) continue;
        if (yield* existsCached(checkout)) {
          hasUnregisteredExistingTarget = true;
          break;
        }
      }
      if (hasUnregisteredExistingTarget) {
        yield* scanSources(collectAllRawSources(), scanned);
      } else {
        registrationsComplete = false;
      }
    } else {
      yield* scanSources(collectAllRawSources(), scanned);
    }
    const saved = yield* snapshots(options?.targetGroupIds);
    const commonDirs = [
      ...new Set(
        saved.flatMap((snapshot) =>
          snapshot.resources.map((resource) => resource.identity.commonDir),
        ),
      ),
    ];
    const commitRefsByCommonDir = new Map<string, ReadonlySet<string>>();
    const prefetchedRefs = yield* Effect.forEach(
      commonDirs,
      (commonDir) =>
        loadCommitRefs(commonDir).pipe(Effect.map((refs) => [commonDir, refs] as const)),
      { concurrency: 4 },
    );
    for (const [commonDir, refs] of prefetchedRefs) {
      if (refs !== undefined) commitRefsByCommonDir.set(commonDir, refs);
    }
    const verifyRepositoryCache = new Map<
      string,
      Exit.Exit<void, WorkspaceRepositoryResolver.WorkspaceRepositoryError>
    >();
    const verifyRepositoryCached = (identity: WorkspaceCheckoutIdentity) =>
      Effect.suspend(() => {
        const key = `${identity.commonDir}\0${identity.commonDirIdentity}`;
        const cached = verifyRepositoryCache.get(key);
        if (cached !== undefined) return cached;
        return resolver.verifyRepository(identity).pipe(
          Effect.exit,
          Effect.tap((exit) =>
            Effect.sync(() => {
              verifyRepositoryCache.set(key, exit);
            }),
          ),
          Effect.flatten,
        );
      });
    // Directory identity (device/inode/birthtime) can drift after checkpoint or filesystem
    // migration while the same checkout paths remain a valid worktree. Only a path change proves
    // replacement during recovery; inspection itself also compares paths against fresh identity.
    const verifyPathsCachedCache = new Map<
      string,
      Exit.Exit<void, WorkspaceRepositoryResolver.WorkspaceRepositoryError>
    >();
    const verifyPathsCached = (identity: WorkspaceCheckoutIdentity) =>
      Effect.suspend(() => {
        const key = `${identity.checkoutRoot}\0${identity.gitDir}\0${identity.commonDir}`;
        const cached = verifyPathsCachedCache.get(key);
        if (cached !== undefined) return cached;
        return Effect.gen(function* () {
          const current = yield* resolver.inspect(identity.checkoutRoot);
          if (
            current.checkoutRoot !== identity.checkoutRoot ||
            current.gitDir !== identity.gitDir ||
            current.commonDir !== identity.commonDir
          ) {
            return yield* new WorkspaceRepositoryResolver.WorkspaceRepositoryError({
              path: identity.checkoutRoot,
              operation: "verify-identity",
              cause: "The checkout was replaced or moved.",
            });
          }
        }).pipe(
          Effect.exit,
          Effect.tap((exit) =>
            Effect.sync(() => {
              verifyPathsCachedCache.set(key, exit);
            }),
          ),
          Effect.flatten,
        );
      });
    return {
      registeredPaths,
      registrationsComplete,
      projectRows,
      projectPaths,
      scopes,
      saved,
      commitRefsByCommonDir,
      existsCached,
      verifyRepositoryCached,
      verifyPathsCached,
      idleSnapshot: yield* loadIdleSnapshot(resolveCanonical, threads, options?.targetThreadIds),
      managedRoots: yield* roots(resolveCanonical),
    };
  });
  const removeEmptyWorkspaceContainer = Effect.fn("ManagedWorktrees.removeEmptyWorkspaceContainer")(
    function* (input: {
      readonly checkoutPath: string;
      readonly managedRoots: ReadonlyArray<string>;
      readonly projectPaths: ReadonlyArray<string>;
      readonly otherRegisteredInsideParent: boolean;
      readonly idleTarget: Pick<Group, "id" | "threads">;
    }) {
      const parent = path.dirname(input.checkoutPath);
      if (
        !isGeneratedWorkspaceContainer(path.basename(parent)) ||
        !input.managedRoots.includes(path.dirname(parent)) ||
        input.managedRoots.some((root) => contains(parent, root)) ||
        input.projectPaths.some((root) => contains(parent, root)) ||
        input.otherRegisteredInsideParent
      )
        return;
      const entries = yield* fs.readDirectory(parent).pipe(Effect.orElseSucceed(() => null));
      if (entries === null || !entries.every((entryName) => entryName === ".DS_Store")) return;
      // An open terminal or provider session can be using the now-empty container.
      const blocked = yield* idleBlockReason({ ...input.idleTarget, paths: [parent] }).pipe(
        Effect.orElseSucceed(() => "busy"),
      );
      if (blocked !== null) return;
      if (entries.includes(".DS_Store")) {
        const dsStore = path.join(parent, ".DS_Store");
        const dsStat = yield* fs.lstat(dsStore).pipe(Effect.orElseSucceed(() => null));
        if (dsStat?.type === "File") {
          yield* fs.remove(dsStore).pipe(Effect.ignore);
        }
      }
      yield* Effect.tryPromise({ try: () => NodeFSP.rmdir(parent), catch: failure }).pipe(
        Effect.ignore,
      );
    },
  );
  const { hasSubmoduleFiles, isDisposableIgnoredEntry } = yield* makeWorktreeFileInspection;
  const hasProtectedWorktreeFiles = Effect.fn("ManagedWorktrees.hasProtectedFiles", {
    attributes: routineSpan,
  })(function* (
    cwd: string,
    entries: ReadonlyArray<string>,
    keepWhen: WorktreeKeepWhen | undefined,
    allowIgnoredFiles: boolean,
  ) {
    for (const entry of entries) {
      if (entry.startsWith("!! ")) {
        if (keepWhen === "any-local-files") {
          if (!(yield* isDisposableIgnoredEntry(cwd, entry.slice(3)))) return true;
          continue;
        }
        if (keepWhen === undefined && !allowIgnoredFiles) return true;
        continue;
      }
      if (keepWhen !== "tracked-changes" || !entry.startsWith("?? ")) return true;
    }
    return false;
  });
  const INSPECTION_FAILURE_WARNING_COOLDOWN_MS = 30 * 60_000;
  const inspectionFailureWarnings = new Map<
    string,
    { readonly at: number; readonly message: string }
  >();
  const inspect = Effect.fn("ManagedWorktrees.inspect")(function* (
    group: Group,
    context: Effect.Success<ReturnType<typeof inspectionContext>>,
    keepWhen?: WorktreeKeepWhen,
    skipBlockedInspection = false,
  ) {
    const { projectRows, projectPaths, scopes, managedRoots } = context;
    const owner = group.threads.find((thread) => thread.deletedAt === null) ?? group.threads[0]!;
    const project = projectRows.find((item) => item.projectId === owner.projectId);
    const saved = context.saved.find((item) => item.id === group.id);
    let reason: string | null = group.paths.some((root) =>
      group.paths.some((target) => root !== target && contains(root, target)),
    )
      ? "Nested worktrees must be cleaned manually."
      : null;
    const resources: ManagedWorktreeGroup["resources"][number][] = [];
    const identities: Array<typeof SavedResource.Type> = [];
    let inspectionFailed = false;
    let ordinaryDirectories = 0;
    const idleReason = idleBlockReasonFromSnapshot(group, context.idleSnapshot);
    if (idleReason !== null) reason = idleReason;
    for (const scope of scopes) {
      if (group.threads.some((thread) => thread.id === scope.threadId)) continue;
      if (scope.paths.some((target) => group.paths.some((root) => contains(root, target))))
        reason ??= "Another task's history still uses this worktree.";
    }
    if (saved?.resources.some((resource) => resource.restoredIdentity !== undefined))
      reason ??= "Finish rebuilding this group before cleaning it again.";
    for (const checkout of group.paths) {
      const present = yield* context.existsCached(checkout);
      const previous = saved?.resources.find(
        (resource) => resource.identity.checkoutRoot === checkout,
      );
      const history = group.threads.flatMap((thread) => {
        if (!thread.workspace)
          return thread.worktreePath === checkout && thread.branch !== null ? [thread.branch] : [];
        return thread.workspace.bindings
          .filter((binding) => binding.executionPath === checkout)
          .flatMap((binding) => binding.launchBranch ?? []);
      });
      const historicalBranch = new Set(history).size === 1 ? history[0]! : null;
      const resource = {
        path: checkout,
        name: path.basename(checkout),
        branch: previous ? previous.branch : historicalBranch,
        branchSource: (previous
          ? "snapshot"
          : historicalBranch === null
            ? "unknown"
            : "history") as NonNullable<ManagedWorktreeGroup["resources"][number]["branchSource"]>,
        present,
        ignoredFiles: false,
        inspection: (present ? "unavailable" : "missing") as NonNullable<
          ManagedWorktreeGroup["resources"][number]["inspection"]
        >,
      };
      resources.push(resource);
      if (!managedRoots.some((root) => root !== checkout && contains(root, checkout)))
        reason ??= "This checkout is outside the managed worktree directories.";
      if (
        group.threads.some((thread) =>
          thread.workspace?.resources.some(
            (resource) => resource.checkoutRoot === checkout && resource.ownership !== "managed",
          ),
        )
      )
        reason ??= "Borrowed repositories cannot be removed.";
      if (projectPaths.some((source) => contains(checkout, source)))
        reason ??= "This directory is used by a project checkout.";
      if (present) {
        if (!(yield* fs.exists(path.join(checkout, ".git")))) {
          resource.inspection = "non-git";
          ordinaryDirectories += !context.registeredPaths.has(checkout) ? 1 : 0;
          reason ??= "Worktree metadata is missing. Files in this directory were retained.";
          continue;
        }
        if (!context.registeredPaths.has(checkout))
          reason ??= "This checkout is not registered with its repository.";
        // Automatic cleanup never removes a group it already has a reason to keep, so the
        // per-checkout git commands below only run when the group could still be removed.
        if (skipBlockedInspection && reason !== null) continue;
        const checked = yield* Effect.gen(function* () {
          const identity = yield* resolver.inspect(checkout);
          resource.inspection = "linked";
          if (identity.checkoutRoot !== checkout || identity.gitDir === identity.commonDir) {
            resource.inspection = "non-git";
            reason ??= "The main repository cannot be removed.";
          }
          if (yield* fs.exists(path.join(identity.gitDir, "locked")))
            reason ??= "This worktree is locked.";
          for (const thread of group.threads) {
            const resource = thread.workspace?.resources.find(
              (item) => item.checkoutRoot === checkout,
            );
            if (!resource) continue;
            const expected = previous?.restoredIdentity ?? resource.identity;
            if (expected.checkoutRoot !== checkout) {
              yield* context.verifyPathsCached(expected);
              continue;
            }
            if (
              identity.checkoutRoot !== expected.checkoutRoot ||
              identity.gitDir !== expected.gitDir ||
              identity.commonDir !== expected.commonDir
            ) {
              return yield* new WorkspaceRepositoryResolver.WorkspaceRepositoryError({
                path: expected.checkoutRoot,
                operation: "verify-identity",
                cause: "The checkout was replaced or moved.",
              });
            }
            // The persisted snapshot keeps the old directory identity when only inode/birthtime
            // drifted (for example after a checkpoint restore or migration). The current valid
            // identity is recorded below, refreshing any future snapshot.
            if (
              !sameDirectoryIdentity(identity.gitDirIdentity, expected.gitDirIdentity, platform) ||
              !sameDirectoryIdentity(
                identity.commonDirIdentity,
                expected.commonDirIdentity,
                platform,
              )
            ) {
              yield* Effect.logDebug(
                "Worktree directory identity drifted; using current identity",
                {
                  checkout,
                  expectedIdentity: expected,
                  currentIdentity: identity,
                },
              );
            }
          }
          // Blocked groups already cannot be removed; skip expensive status and submodule scans
          // while still resolving identity and branch for the manual worktree list.
          if (reason === null) {
            const status = yield* git.execute({
              operation: "ManagedWorktrees.inspect",
              cwd: checkout,
              args: [
                "status",
                "--porcelain",
                "-z",
                "--untracked-files=normal",
                "--ignored",
                "--ignore-submodules=none",
              ],
              appendTruncationMarker: true,
            });
            if (status.stdoutTruncated)
              reason ??= "The status output was truncated; this worktree was retained.";
            const entries = status.stdout.split("\0").filter(Boolean);
            resource.ignoredFiles = entries.some((entry) => entry.startsWith("!! "));
            if (yield* hasProtectedWorktreeFiles(checkout, entries, keepWhen, true))
              reason ??= "This worktree has local changes or untracked files.";
          }
          if (skipBlockedInspection && reason !== null) return;
          const ref = yield* git.execute({
            operation: "ManagedWorktrees.branch",
            cwd: checkout,
            args: ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"],
          });
          const refLines = ref.stdout
            .trim()
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
          let commitSha: string;
          let rawBranch: string;
          if (refLines.length >= 2) {
            commitSha = refLines[0]!;
            rawBranch = refLines[1]!;
          } else {
            rawBranch = refLines[0] ?? "HEAD";
            commitSha = (yield* git.resolveCommit({ cwd: checkout, revision: "HEAD" })).commitSha;
          }
          const branch = rawBranch === "HEAD" ? null : rawBranch;
          resource.branch = branch;
          resource.branchSource = "git";
          identities.push({
            identity,
            branch,
            commit: commitSha,
            ref: `refs/t3/worktree-cleanup/${group.id}/${identities.length}`,
            removed: false,
          });
          if (reason === null && (yield* hasSubmoduleFiles(identity)))
            reason ??= "Worktrees containing submodules must be cleaned manually.";
        }).pipe(Effect.result);
        if (checked._tag === "Failure") {
          resource.inspection = "unavailable";
          inspectionFailed = true;
          reason = "Could not inspect this checkout. Check the server logs and retry.";
          const now = yield* Clock.currentTimeMillis;
          const failure = checked.failure as unknown;
          const message =
            typeof failure === "object" && failure !== null && "message" in failure
              ? String(failure.message)
              : String(failure);
          const previousWarning = inspectionFailureWarnings.get(checkout);
          if (
            previousWarning === undefined ||
            previousWarning.message !== message ||
            now < previousWarning.at ||
            now - previousWarning.at >= INSPECTION_FAILURE_WARNING_COOLDOWN_MS
          ) {
            inspectionFailureWarnings.delete(checkout);
            if (inspectionFailureWarnings.size >= 512) {
              const oldest = inspectionFailureWarnings.keys().next().value;
              if (oldest !== undefined) inspectionFailureWarnings.delete(oldest);
            }
            inspectionFailureWarnings.set(checkout, { at: now, message });
            yield* Effect.logWarning("Worktree inspection failed", {
              checkout,
              error: checked.failure,
            });
          }
        } else {
          inspectionFailureWarnings.delete(checkout);
        }
      } else if (previous) {
        identities.push(previous);
      } else {
        reason ??= "Some working directories are missing and have no cleanup snapshot.";
      }
    }
    const missing = resources.filter((resource) => !resource.present).length;
    const nonBackgroundIdleReason =
      saved !== undefined && idleReason !== null
        ? idleBlockReasonFromSnapshot(group, context.idleSnapshot, {
            ignorePendingBackgroundTasks: true,
          })
        : idleReason;
    // Only re-check live idle state when pending background tasks are the sole snapshot blocker.
    const restoreIdleReason =
      saved !== undefined && idleReason !== null && nonBackgroundIdleReason === null
        ? yield* idleBlockReason(group, { allowOwedDelegatedCompletion: true }).pipe(
            Effect.catch((cause) => Effect.succeed(failure(cause).message)),
          )
        : idleReason;
    if (
      idleReason !== null &&
      restoreIdleReason === null &&
      missing === resources.length &&
      reason === idleReason
    ) {
      reason = null;
    }
    let restorable = saved !== undefined && restoreIdleReason === null;
    if (restorable && saved) {
      const recovery = yield* Effect.forEach(saved.resources, (resource) =>
        Effect.gen(function* () {
          yield* context.verifyRepositoryCached(resource.identity);
          // A leftover directory without `.git` is rebuilt by restore, not verified as a worktree.
          if (
            (yield* context.existsCached(resource.identity.checkoutRoot)) &&
            (yield* context.existsCached(path.join(resource.identity.checkoutRoot, ".git")))
          )
            yield* context.verifyPathsCached(resource.restoredIdentity ?? resource.identity);
          const targetRef =
            resource.branch === null ? resource.ref : `refs/heads/${resource.branch}`;
          const prefetchedRefs = context.commitRefsByCommonDir.get(resource.identity.commonDir);
          const coveredByPrefetch =
            targetRef.startsWith("refs/heads/") ||
            targetRef.startsWith("refs/t3/worktree-cleanup/");
          if (prefetchedRefs !== undefined && coveredByPrefetch) {
            if (!prefetchedRefs.has(targetRef)) {
              return yield* new ManagedWorktreeError({
                detail: `Retained reference '${targetRef}' was not found.`,
              });
            }
          } else {
            yield* git.execute({
              operation: "ManagedWorktrees.inspectRecovery",
              cwd: resource.identity.commonDir,
              args: [
                "--git-dir",
                resource.identity.commonDir,
                "rev-parse",
                "--verify",
                `${targetRef}^{commit}`,
              ],
            });
          }
        }),
      ).pipe(Effect.result);
      restorable = recovery._tag === "Success";
      if (!restorable)
        reason ??=
          "The saved checkout cannot be rebuilt. Check its repository and retained references.";
    }
    const status =
      missing === resources.length
        ? "removed"
        : inspectionFailed
          ? "failed"
          : reason
            ? "blocked"
            : saved
              ? "partial"
              : "ready";
    const excluded =
      !saved &&
      ordinaryDirectories === resources.length &&
      group.threads.every((thread) => !thread.workspace && thread.branch === null) &&
      group.paths.every((checkout) => !managedRoots.some((root) => contains(root, checkout)));
    const token = yield* fingerprint({
      identities,
      threads: group.threads.map((thread) => [
        thread.id,
        thread.workspace?.id,
        thread.worktreePath,
        thread.deletedAt,
      ]),
    });
    const report: ManagedWorktreeGroup = {
      id: group.id,
      fingerprint: token,
      projectId: owner.projectId,
      projectTitle: project?.title ?? owner.projectId,
      title: owner.title,
      threads: group.threads
        .filter((thread) => thread.deletedAt === null)
        .map((thread) => ({ id: thread.id, title: thread.title })),
      resources,
      recoveryPending: saved !== undefined,
      status,
      actions: { remove: status === "ready" || status === "partial", restore: restorable },
      reason:
        status === "removed" && !saved
          ? "The working directory no longer exists. Thread history is kept."
          : reason,
    };
    return { report, identities, saved, excluded };
  });
  const list = Effect.fn("ManagedWorktrees.list")(function* (input: ManagedWorktreesListOptions) {
    const { groups: filteredGroups, threads } = yield* inventoryWithThreads(
      (group) =>
        (input.projectIds === undefined ||
          group.threads.some((thread) => input.projectIds!.includes(thread.projectId))) &&
        (input.threadIds === undefined ||
          group.threads.some((thread) => input.threadIds!.has(thread.id))),
    );
    if (filteredGroups.length === 0) return [];
    const context = yield* inspectionContext({
      threads,
      targetGroupIds: new Set(filteredGroups.map((group) => group.id)),
      targetThreadIds: new Set(
        filteredGroups.flatMap((group) =>
          group.threads.filter((thread) => thread.deletedAt === null).map((thread) => thread.id),
        ),
      ),
      ...(input.projectIds !== undefined || input.threadIds !== undefined
        ? { targetPaths: filteredGroups.flatMap((group) => group.paths) }
        : {}),
      registrationTargets: {
        threads: filteredGroups.flatMap((group) => group.threads),
        paths: filteredGroups.flatMap((group) => group.paths),
      },
    });
    return yield* Effect.forEach(
      filteredGroups,
      (group) =>
        inspect(
          group,
          context,
          resolveGroupKeepWhen(group, input.resolveKeepWhen),
          input.skipBlockedInspection,
        ).pipe(
          Effect.map((result) => (result.excluded ? null : result.report)),
          Effect.catch((cause) =>
            Effect.succeed({
              id: group.id,
              fingerprint: "unavailable",
              actions: { remove: false, restore: false },
              projectId: group.threads[0]!.projectId,
              projectTitle: group.threads[0]!.projectId,
              title: group.threads[0]!.title,
              threads: group.threads.map((thread) => ({ id: thread.id, title: thread.title })),
              resources: group.paths.map((checkout) => ({
                path: checkout,
                name: path.basename(checkout),
                branch: null,
                present: false,
                inspection: "unavailable" as const,
                branchSource: "unknown" as const,
                ignoredFiles: false,
              })),
              status: "failed" as const,
              recoveryPending: context.saved.some((snapshot) => snapshot.id === group.id),
              reason: failure(cause).message,
            }),
          ),
        ),
      { concurrency: 4 },
    ).pipe(Effect.map((reports) => reports.filter((report) => report !== null)));
  }, Effect.mapError(failure));
  const remove = Effect.fn("ManagedWorktrees.remove")(function* (
    input: ManagedWorktreesRemoveInput,
    options?: {
      readonly beforeRemove: Effect.Effect<void, ManagedWorktreeError>;
      readonly releaseIdleSessions: boolean;
      readonly keepWhen: WorktreeKeepWhen;
    },
  ) {
    const initialGroups = input.targets.length > 0 ? yield* inventory() : [];
    const initialGroupsById = new Map(initialGroups.map((entry) => [entry.id, entry]));
    const removedPaths = new Set<string>();
    return yield* Effect.forEach(
      input.targets,
      (target) =>
        Effect.gen(function* () {
          const group = initialGroupsById.get(target.id);
          if (!group) {
            return {
              id: target.id,
              outcome: "skipped" as const,
              detail: "The worktree group changed. Refresh the list.",
            };
          }
          const result = yield* (options?.beforeRemove ?? Effect.void).pipe(
            Effect.andThen(
              assertIdle(group, { releaseIdleSessions: options?.releaseIdleSessions }),
            ),
            Effect.andThen(
              withWorkspaceLeases(
                group.threads.flatMap(
                  (thread) =>
                    thread.workspace?.resources.map(
                      (resource) => `checkout:${resource.checkoutRoot}`,
                    ) ?? [],
                ),
                withWorkspaceLeases(
                  group.paths,
                  Effect.gen(function* () {
                    const { groups: currentGroups, threads: currentThreads } =
                      yield* inventoryWithThreads((candidate) =>
                        candidate.paths.includes(group.paths[0]!),
                      );
                    const current = currentGroups.find((entry) => entry.id === target.id);
                    if (!current)
                      return yield* new ManagedWorktreeError({
                        detail: "The worktree group changed. Refresh the list.",
                      });
                    const checkedContext = yield* inspectionContext({
                      threads: currentThreads,
                      targetGroupIds: new Set([current.id]),
                      targetThreadIds: new Set(
                        current.threads
                          .filter((thread) => thread.deletedAt === null)
                          .map((thread) => thread.id),
                      ),
                      targetPaths: current.paths,
                      ...(current.paths.some((checkout) =>
                        isGeneratedWorkspaceContainer(path.basename(path.dirname(checkout))),
                      )
                        ? {}
                        : { registrationTargets: current }),
                    });
                    const checked = yield* inspect(current, checkedContext, options?.keepWhen);
                    if (checked.report.fingerprint !== target.fingerprint)
                      return yield* new ManagedWorktreeError({
                        detail: "The worktree changed since inspection. Refresh and confirm again.",
                      });
                    if (!checked.report.actions?.remove)
                      return yield* new ManagedWorktreeError({
                        detail: checked.report.reason ?? "This group cannot be cleaned.",
                      });
                    if (
                      options === undefined &&
                      !input.deleteIgnoredFiles &&
                      checked.report.resources.some((resource) => resource.ignoredFiles)
                    )
                      return yield* new ManagedWorktreeError({
                        detail: "Confirm deletion of ignored files first.",
                      });
                    if (
                      checked.saved?.resources.some(
                        (resource) => resource.restoredIdentity !== undefined,
                      )
                    )
                      return yield* new ManagedWorktreeError({
                        detail: "Finish rebuilding this group before cleaning it again.",
                      });
                    let snapshot: Snapshot = {
                      id: current.id,
                      threads: current.threads.map((thread) => ({
                        id: thread.id,
                        ...(thread.workspace ? { workspace: thread.workspace } : {}),
                      })),
                      resources: checked.identities,
                    };
                    for (const resource of snapshot.resources) {
                      if (yield* fs.exists(resource.identity.checkoutRoot))
                        yield* repoMetadataLocks.withLock(
                          yield* canonical(resource.identity.commonDir),
                          git.execute({
                            operation: "ManagedWorktrees.retainCommit",
                            cwd: resource.identity.checkoutRoot,
                            args: ["update-ref", resource.ref, resource.commit],
                          }),
                        );
                    }
                    yield* save(snapshot);
                    for (const resource of snapshot.resources) {
                      if (!(yield* fs.exists(resource.identity.checkoutRoot))) continue;
                      yield* options?.beforeRemove ?? Effect.void;
                      yield* assertIdle(current, {
                        releaseIdleSessions: options?.releaseIdleSessions,
                      });
                      yield* resolver.verify(resource.identity);
                      const status = yield* git.execute({
                        operation: "ManagedWorktrees.recheck",
                        cwd: resource.identity.checkoutRoot,
                        args: [
                          "status",
                          "--porcelain",
                          "-z",
                          "--untracked-files=normal",
                          "--ignored",
                          "--ignore-submodules=none",
                        ],
                        appendTruncationMarker: true,
                      });
                      if (
                        status.stdoutTruncated ||
                        (yield* hasProtectedWorktreeFiles(
                          resource.identity.checkoutRoot,
                          status.stdout.split("\0").filter(Boolean),
                          options?.keepWhen,
                          input.deleteIgnoredFiles,
                        ))
                      )
                        return yield* new ManagedWorktreeError({
                          detail:
                            "Local changes appeared during cleanup. Remaining worktrees were retained.",
                        });
                      const branch = yield* git.execute({
                        operation: "ManagedWorktrees.recheckBranch",
                        cwd: resource.identity.checkoutRoot,
                        args: ["rev-parse", "HEAD^{commit}", "--abbrev-ref", "HEAD"],
                      });
                      const head = branch.stdout.trim().split(/\r?\n/);
                      if (
                        branch.stdoutTruncated ||
                        head.length !== 2 ||
                        head[0] !== resource.commit ||
                        head[1] !== (resource.branch ?? "HEAD")
                      )
                        return yield* new ManagedWorktreeError({
                          detail: "The branch or commit changed during cleanup.",
                        });
                      if (yield* hasSubmoduleFiles(resource.identity))
                        return yield* new ManagedWorktreeError({
                          detail: "Worktrees containing submodules must be cleaned manually.",
                        });
                      if (options?.keepWhen === "tracked-changes")
                        yield* cleanUntrackedCheckout(resource.identity.checkoutRoot);
                      const commonDirKey = yield* canonical(resource.identity.commonDir);
                      const removeTree = removeLinkedWorktree({
                        stopWorktreeIndexRefresh: git.stopWorktreeIndexRefresh,
                        operation: "ManagedWorktrees.remove",
                        cwd: resource.identity.commonDir,
                        repositoryGitDir: resource.identity.commonDir,
                        worktreePath: resource.identity.checkoutRoot,
                        force: false,
                        makeWritable: true,
                        execute: git.execute,
                        run: (args, cwd) =>
                          repoMetadataLocks.withLock(
                            commonDirKey,
                            git.execute({
                              operation: "ManagedWorktrees.remove",
                              cwd,
                              args,
                            }),
                          ),
                      }).pipe(
                        Effect.provideService(FileSystem.FileSystem, fs),
                        Effect.provideService(Path.Path, path),
                        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                      );
                      yield* removeTree;
                      removedPaths.add(resource.identity.checkoutRoot);
                      if (checkedContext.registrationsComplete) {
                        const parentDir = path.dirname(resource.identity.checkoutRoot);
                        yield* containerCleanupLocks.withLock(
                          parentDir,
                          removeEmptyWorkspaceContainer({
                            checkoutPath: resource.identity.checkoutRoot,
                            managedRoots: checkedContext.managedRoots,
                            projectPaths: checkedContext.projectPaths,
                            otherRegisteredInsideParent: [...checkedContext.registeredPaths].some(
                              (checkout) =>
                                contains(parentDir, checkout) &&
                                !current.paths.includes(checkout) &&
                                !removedPaths.has(checkout),
                            ),
                            idleTarget: current,
                          }),
                        );
                      }
                      snapshot = Object.assign({}, snapshot, {
                        resources: snapshot.resources.map((entry) =>
                          entry.identity.checkoutRoot === resource.identity.checkoutRoot
                            ? { ...entry, removed: true }
                            : entry,
                        ),
                      });
                      yield* save(snapshot);
                    }
                  }),
                ),
              ),
            ),
            Effect.result,
          );
          return result._tag === "Success"
            ? {
                id: target.id,
                outcome: "removed" as const,
                detail: "Worktrees removed. Branches and thread history retained.",
              }
            : {
                id: target.id,
                outcome: "failed" as const,
                detail: failure(result.failure).message,
              };
        }),
      { concurrency: options === undefined ? 3 : 1 },
    );
  }, Effect.mapError(failure));
  const restore = Effect.fn("ManagedWorktrees.restore")(function* (
    input: ManagedWorktreesRestoreInput,
  ) {
    const saved = yield* findSnapshotForThread(input.threadId);
    if (!saved) return;
    const group = (yield* inventory()).find((entry) => entry.id === saved.id);
    if (!group)
      return yield* new ManagedWorktreeError({
        detail: "The saved worktree group no longer matches its threads.",
      });
    yield* assertIdle(group, { allowOwedDelegatedCompletion: true });
    yield* withWorkspaceLeases(
      group.threads.flatMap(
        (thread) =>
          thread.workspace?.resources.map((resource) => `checkout:${resource.checkoutRoot}`) ?? [],
      ),
      withWorkspaceLeases(
        group.paths,
        Effect.gen(function* () {
          yield* assertIdle(group, { allowOwedDelegatedCompletion: true });
          let snapshot = yield* findSnapshotByGroupId(saved.id);
          if (!snapshot) return;
          for (const resource of snapshot.resources) {
            if (yield* fs.exists(resource.identity.checkoutRoot)) {
              yield* resolver.verify(resource.restoredIdentity ?? resource.identity);
              continue;
            }
            const common = yield* fs.realPath(resource.identity.commonDir);
            yield* resolver.verifyRepository(resource.identity);
            const branch = resource.branch;
            const revision = branch === null ? resource.ref : `refs/heads/${branch}`;
            yield* fs.makeDirectory(path.dirname(resource.identity.checkoutRoot), {
              recursive: true,
            });
            yield* git.execute({
              operation: "ManagedWorktrees.restore",
              cwd: common,
              args: [
                "--git-dir",
                common,
                "worktree",
                "add",
                ...(branch === null ? ["--detach"] : []),
                "--",
                resource.identity.checkoutRoot,
                branch ?? revision,
              ],
            });
            const restoredIdentity = yield* resolver.inspect(resource.identity.checkoutRoot);
            if (
              !sameDirectoryIdentity(
                restoredIdentity.commonDirIdentity,
                resource.identity.commonDirIdentity,
                platform,
              )
            )
              return yield* new ManagedWorktreeError({
                detail: "The source repository was replaced. Recovery stopped.",
              });
            snapshot = Object.assign({}, snapshot, {
              resources: snapshot.resources.map((entry) =>
                entry.identity.checkoutRoot === resource.identity.checkoutRoot
                  ? { ...entry, restoredIdentity }
                  : entry,
              ),
            });
            yield* save(snapshot);
          }
          for (const member of snapshot.threads) {
            if (!member.workspace) continue;
            const { thread, providerSessions } = yield* projections.getThreadRecords(member.id, [
              "providerSessions",
            ]);
            if (thread.deletedAt !== null) continue;
            if (thread.workspace?.id === member.restoredWorkspace?.id) continue;
            if (thread.workspace?.id !== member.workspace.id)
              return yield* new ManagedWorktreeError({
                detail: "The thread's workspace changed after cleanup.",
              });
            const revision = member.restoredWorkspace ?? {
              ...member.workspace,
              id: WorkspaceRevisionId.make(yield* random.uuidV4().pipe(Effect.orDie)),
              previousRevisionId: member.workspace.id,
              createdAt: DateTime.formatIso(yield* DateTime.now),
              resources: member.workspace.resources.map((resource) => {
                const restored = snapshot!.resources.find(
                  (entry) => entry.identity.checkoutRoot === resource.checkoutRoot,
                )?.restoredIdentity;
                return restored
                  ? {
                      ...resource,
                      // The source identity was verified above; retain its persisted binding invariant.
                      identity: {
                        ...restored,
                        commonDirIdentity: resource.identity.commonDirIdentity,
                      },
                      generation: resource.generation + 1,
                    }
                  : resource;
              }),
            };
            snapshot = Object.assign({}, snapshot, {
              threads: snapshot.threads.map((entry) =>
                entry.id === member.id ? { ...entry, restoredWorkspace: revision } : entry,
              ),
            });
            yield* save(snapshot);
            for (const session of providerSessions.filter((entry) => entry.status !== "stopped")) {
              yield* sessions.detach({
                providerSessionId: session.id,
                threadId: member.id,
                revokeMcpCredential: true,
              });
              yield* orchestrator.dispatch({
                type: "provider-session.detach",
                commandId: CommandId.make(`worktree-restore:${revision.id}:${session.id}`),
                threadId: member.id,
                providerSessionId: session.id,
                reason: "Worktree recovery",
              });
            }
            yield* orchestrator.dispatch({
              type: "thread.workspace.bind",
              commandId: CommandId.make(`worktree-restore:${revision.id}`),
              threadId: member.id,
              expectedWorkspaceRevisionId: member.workspace.id,
              workspace: revision,
              restoringFromCleanup: true,
            });
          }
          yield* sql`DELETE FROM managed_worktree_snapshots WHERE group_id = ${snapshot.id}`;
        }),
      ),
    );
  }, Effect.mapError(failure));
  const registrations = Effect.fn("ManagedWorktrees.residualRegistrations")(function* (
    cwd: string,
  ) {
    const result = yield* git.execute({
      operation: "ManagedWorktrees.residualRegistrations",
      cwd,
      args: ["worktree", "list", "--porcelain", "-z"],
      maxOutputBytes: 1024 * 1024,
    });
    if (result.stdoutTruncated)
      return yield* new ManagedWorktreeError({
        detail: "Could not inspect all worktree registrations.",
      });
    return yield* Effect.forEach(result.stdout.split("\0\0").filter(Boolean), (record) =>
      Effect.gen(function* () {
        const fields = record.split("\0");
        const root = fields.find((field) => field.startsWith("worktree "))?.slice(9);
        return {
          path: root ? yield* canonical(root) : null,
          locked: fields.some((field) => field === "locked" || field.startsWith("locked ")),
        };
      }),
    );
  });
  const residualContext = Effect.fn("ManagedWorktrees.residualContext")(function* () {
    const context = yield* inspectionContext();
    const threads = yield* readThreads(true);
    const members = yield* Effect.forEach(threads, (thread) =>
      Effect.gen(function* () {
        const paths = threadPaths(thread);
        if (paths.length === 0) {
          const root =
            thread.projectWorkspaceRoot ??
            context.projectRows.find((project) => project.projectId === thread.projectId)
              ?.workspaceRoot;
          if (root !== undefined) paths.push(root);
          paths.push(
            ...(thread.workspaceConfiguration?.roots.map((root) => root.sourcePath) ?? []),
          );
        }
        return { thread, paths: yield* Effect.forEach(paths, canonical) };
      }),
    );
    const scratch = yield* canonical(scratchFolderRoot(config.baseDir, path));
    const paths = yield* residualDirectoryPaths(
      context.managedRoots,
      scratch,
      members.filter(({ thread }) => thread.deletedAt !== null).flatMap(({ paths }) => paths),
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    const preparing = yield* sql<{ path: string }>`
      SELECT json_extract(r.value, '$.path') AS path
      FROM workspace_preparations p, json_each(p.payload_json, '$.resources') r
      WHERE json_extract(r.value, '$.path') IS NOT NULL
        AND (
          json_extract(r.value, '$.ready') IS NOT 1
          OR EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs run
            WHERE run.thread_id = p.thread_id
              AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          )
          OR EXISTS (
            SELECT 1 FROM workspace_restores wr
            WHERE wr.thread_id = p.thread_id AND wr.stage != 'complete'
          )
          OR NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads t
            WHERE t.thread_id = p.thread_id
              AND (
                t.deleted_at IS NOT NULL
                OR (json_valid(t.payload_json) AND json_extract(t.payload_json, '$.workspace') IS NOT NULL)
              )
          )
        )
    `;
    const pendingPaths = yield* Effect.forEach(preparing, (row) => canonical(row.path));
    const sources = [
      ...new Set([
        ...context.projectRows.flatMap((project) => [
          project.workspaceRoot,
          ...(project.workspaceConfig?.roots.map((root) => root.sourcePath) ?? []),
        ]),
        ...threads.flatMap(
          (thread) => thread.workspace?.bindings.map((binding) => binding.sourcePathAtBind) ?? [],
        ),
      ]),
    ];
    const inspectedSources = yield* Effect.forEach(
      sources,
      (source) =>
        Effect.gen(function* () {
          const result = yield* Effect.gen(function* () {
            if (!(yield* fs.exists(path.join(source, ".git")))) return [];
            return yield* registrations(source);
          }).pipe(Effect.result);
          if (result._tag === "Failure")
            yield* Effect.logWarning("Could not inspect residual worktree source", {
              source,
              cause: result.failure,
            });
          return { source, result };
        }),
      { concurrency: 4 },
    );
    const registered = inspectedSources.flatMap(({ result }) =>
      result._tag === "Success" ? result.success : [],
    );
    const failedSources = new Set(
      inspectedSources
        .filter(({ result }) => result._tag === "Failure")
        .map(({ source }) => source),
    );
    return { ...context, members, scratch, paths, pendingPaths, registered, failedSources };
  });
  const inspectResidual = Effect.fn("ManagedWorktrees.inspectResidual")(function* (
    target: string,
    context: Effect.Success<ReturnType<typeof residualContext>>,
  ) {
    const overlaps = (root: string) => contains(target, root) || contains(root, target);
    const members = context.members.filter((member) => member.paths.some(overlaps));
    const stat = yield* fs.lstat(target);
    const gitPath = path.join(target, ".git");
    const marker = yield* fs
      .lstat(gitPath)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
    let reason: string | null =
      Option.isNone(stat.ino) && Option.isNone(stat.birthtime)
        ? "Could not verify the directory identity."
        : null;
    if (stat.type !== "Directory" || (yield* canonical(target)) !== target)
      reason = "Symbolic links and replaced directories cannot be cleaned.";
    if (
      ![...context.managedRoots, context.scratch].some(
        (root) => root !== target && contains(root, target),
      )
    )
      reason ??= "This checkout is outside the managed worktree directories.";
    if (
      context.projectPaths.some(
        (root) =>
          contains(target, root) ||
          (contains(root, target) &&
            root !== context.scratch &&
            !context.managedRoots.some((managed) => contains(root, managed))),
      )
    )
      reason ??= "This directory is used by a project checkout.";
    const damagedSettledWorktree =
      marker === null &&
      context.managedRoots.some((root) => root !== target && contains(root, target)) &&
      members.some(({ paths }) => paths.includes(target)) &&
      members.every(
        ({ thread }) =>
          thread.deletedAt !== null ||
          ((thread.workspace !== undefined || thread.branch !== null) &&
            thread.pinnedAt == null &&
            thread.settledOverride !== "active" &&
            (thread.settledAt !== null || thread.archivedAt !== null)),
      );
    const foreignScope = context.scopes.some(
      (scope) =>
        scope.paths.some(overlaps) &&
        (!damagedSettledWorktree || !members.some(({ thread }) => thread.id === scope.threadId)),
    );
    if (
      (!damagedSettledWorktree && members.some(({ thread }) => thread.deletedAt === null)) ||
      foreignScope
    )
      reason ??= "This directory is still referenced by a thread or its history.";
    if (
      members.some(({ thread }) =>
        thread.workspace?.resources.some(
          (resource) => overlaps(resource.checkoutRoot) && resource.ownership !== "managed",
        ),
      )
    )
      reason ??= "Borrowed repositories cannot be removed.";
    if (context.pendingPaths.some(overlaps))
      reason ??= "Workspace preparation is still using this directory.";
    if (
      members.some(({ thread }) => {
        const project = context.projectRows.find(
          (project) => project.projectId === thread.projectId,
        );
        const sources = [
          ...(thread.workspace?.bindings.map((binding) => binding.sourcePathAtBind) ?? []),
          ...(project
            ? [
                project.workspaceRoot,
                ...(project.workspaceConfig?.roots.map((root) => root.sourcePath) ?? []),
              ]
            : []),
        ];
        return sources.some((source) => context.failedSources.has(source));
      })
    )
      reason ??= "Could not inspect this directory's source repository. Repair it and retry.";
    if (
      context.registered.some(
        (entry) => entry.path !== null && contains(target, entry.path) && entry.locked,
      )
    )
      reason ??= "This worktree is locked.";
    const idle = yield* idleBlockReason({
      id: target,
      paths: [target],
      threads: members.map(({ thread }) => thread),
    }).pipe(Effect.result);
    if (idle._tag === "Failure") reason ??= failure(idle.failure).message;
    else if (idle.success !== null) reason ??= idle.success;
    for (const { thread } of members) {
      const pending =
        yield* sql`SELECT 1 FROM orchestration_v2_effect_outbox WHERE thread_id = ${thread.id} AND status NOT IN ('succeeded', 'cancelled') LIMIT 1`;
      const projection = yield* projections.getThreadRecords(thread.id, [
        "runs",
        "runtimeRequests",
      ]);
      const shell = yield* projections.getThreadShell(thread.id);
      if (
        pending.length > 0 ||
        projection.runs.some((run) =>
          ["queued", "preparing", "starting", "running", "waiting"].includes(run.status),
        ) ||
        projection.runtimeRequests.some((request) => request.status === "pending") ||
        (shell?.pendingBackgroundTasks?.length ?? 0) > 0
      )
        reason ??= "Thread tasks or deletion cleanup are still pending.";
    }
    let identity: WorkspaceCheckoutIdentity | null = null;
    let kind: ResidualWorktree["kind"] = "folder";
    if (marker !== null) {
      kind = marker.type === "Directory" ? "repository" : "worktree";
      if (marker.type !== "Directory" && marker.type !== "File")
        reason ??= "Symbolic links and replaced directories cannot be cleaned.";
      else {
        const inspected = yield* resolver.inspect(target).pipe(Effect.result);
        if (inspected._tag === "Failure")
          reason ??= "Could not inspect this checkout. Check the server logs and retry.";
        else {
          identity = inspected.success;
          if (identity.checkoutRoot !== target)
            reason ??= "The repository points to a different directory.";
          if (yield* fs.exists(path.join(identity.gitDir, "locked")))
            reason ??= "This worktree is locked.";
          if (kind === "repository") {
            const linked = yield* registrations(target);
            if (linked.some((entry) => entry.path !== null && !contains(target, entry.path)))
              reason ??= "Other worktrees still depend on this repository.";
          } else if (identity.gitDir === identity.commonDir)
            reason ??= "The main repository cannot be removed.";
        }
      }
    }
    let nestedRepositories: string[] = [];
    if (reason === null) {
      const nested = yield* residualNestedRepositories(target).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.result,
      );
      if (nested._tag === "Failure") reason = nested.failure.message;
      else {
        nestedRepositories = nested.success;
        if (nestedRepositories.length > 0)
          reason =
            "This folder contains repositories. Select them separately before cleaning the parent folder.";
      }
    }
    const threads = members.map(({ thread }) => ({
      id: thread.id,
      title: thread.title,
      deleted: thread.deletedAt !== null,
    }));
    const checked: ResidualWorktree = {
      id: target,
      path: target,
      kind,
      bytes: null,
      threads,
      reason,
      fingerprint: yield* fingerprint([
        target,
        String(stat.dev),
        String(Option.getOrNull(stat.ino)),
        String(Option.getOrNull(stat.birthtime)?.getTime()),
        identity,
        kind,
        threads,
      ]),
    };
    return { checked, identity, nestedRepositories, damagedSettledWorktree, members };
  });
  const residualResults = yield* Ref.make<ReadonlyArray<ManagedWorktreeResult>>([]);
  const listResiduals = Effect.gen(function* () {
    const context = yield* residualContext();
    const rows: ResidualWorktree[] = [];
    const measurementDeadline = (yield* Clock.currentTimeMillis) + 10_000;
    const pending = new Set(context.paths);
    for (const target of pending) {
      if (!(yield* fs.exists(target))) continue;
      const inspected = yield* inspectResidual(target, context).pipe(Effect.result);
      if (inspected._tag === "Failure") {
        rows.push({
          id: target,
          path: target,
          fingerprint: "unavailable",
          kind: "folder",
          bytes: null,
          threads: [],
          reason: failure(inspected.failure).message,
        });
        continue;
      }
      const { checked, nestedRepositories, damagedSettledWorktree } = inspected.success;
      for (const repository of nestedRepositories) pending.add(repository);
      // Live worktrees already have their own management list, except damaged worktrees
      // whose `.git` metadata is gone and whose threads have settled.
      if (
        !(damagedSettledWorktree && nestedRepositories.length === 0) &&
        checked.threads.length > 0 &&
        checked.threads.every((thread) => !thread.deleted)
      )
        continue;
      rows.push({
        ...checked,
        bytes:
          checked.reason === null && (yield* Clock.currentTimeMillis) < measurementDeadline
            ? yield* residualDirectoryBytes(target).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
              )
            : null,
      });
    }
    return { directories: rows, results: yield* Ref.get(residualResults) };
  }).pipe(Effect.mapError(failure));
  const removeResiduals = Effect.fn("ManagedWorktrees.removeResiduals")(function* (
    input: ResidualWorktreesRemoveInput,
  ) {
    const resolveCanonical = makeCanonicalCache();
    const rootCommonByRoot = new Map<string, string | null>();
    const results: ManagedWorktreeResult[] = [];
    for (const target of input.targets) {
      const result = yield* withCheckpointRestoreReservation(
        fs,
        path,
        target.id,
        withWorkspaceLeases(
          [`checkout:${target.id}`],
          withWorkspaceLeases(
            [target.id],
            Effect.gen(function* () {
              const context = yield* residualContext();
              if (
                !context.paths.some((root) => contains(root, target.id)) ||
                !(yield* fs.exists(target.id)) ||
                (yield* canonical(target.id)) !== target.id
              )
                return "skipped" as const;
              const { checked, identity, members } = yield* inspectResidual(target.id, context);
              if (checked.reason !== null)
                return yield* new ManagedWorktreeError({ detail: checked.reason });
              if (checked.fingerprint !== target.fingerprint)
                return yield* new ManagedWorktreeError({
                  detail: "The worktree changed since inspection. Refresh and confirm again.",
                });
              const commonDirKey =
                checked.kind === "worktree" && identity !== null
                  ? yield* resolveCanonical(identity.commonDir)
                  : null;
              const candidateBranches = new Set<string>();
              if (checked.kind === "worktree" && identity !== null && commonDirKey !== null) {
                const checkedOut = yield* git
                  .execute({
                    operation: "ManagedWorktrees.residualBranch",
                    cwd: checked.path,
                    args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
                    allowNonZeroExit: true,
                  })
                  .pipe(
                    Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : "")),
                    Effect.orElseSucceed(() => ""),
                  );
                if (checkedOut !== "") candidateBranches.add(checkedOut);
                for (const { thread } of members) {
                  if (thread.deletedAt === null) continue;
                  if (thread.workspace !== undefined) {
                    const bindingsByResource = new Map(
                      thread.workspace.bindings.map((binding) => [binding.resourceId, binding]),
                    );
                    for (const resource of thread.workspace.resources) {
                      if (
                        resource.ownership !== "managed" ||
                        (yield* canonical(resource.checkoutRoot)) !== checked.path
                      )
                        continue;
                      const binding = bindingsByResource.get(resource.id);
                      if (binding?.launchBranch != null)
                        candidateBranches.add(binding.launchBranch);
                      if (
                        binding?.rootId === thread.workspace.primaryRootId &&
                        thread.branch !== null
                      )
                        candidateBranches.add(thread.branch);
                    }
                  } else if (
                    thread.branch !== null &&
                    thread.worktreePath !== null &&
                    (yield* canonical(thread.worktreePath)) === checked.path
                  ) {
                    candidateBranches.add(thread.branch);
                  }
                }
                yield* resolver.verify(identity);
                yield* removeLinkedWorktree({
                  stopWorktreeIndexRefresh: git.stopWorktreeIndexRefresh,
                  operation: "ManagedWorktrees.removeResiduals",
                  cwd: identity.commonDir,
                  repositoryGitDir: identity.commonDir,
                  worktreePath: checked.path,
                  force: true,
                  makeWritable: true,
                  execute: git.execute,
                  run: (args, cwd) =>
                    repoMetadataLocks.withLock(
                      commonDirKey,
                      git.execute({
                        operation: "ManagedWorktrees.removeResiduals",
                        cwd,
                        args,
                      }),
                    ),
                }).pipe(
                  Effect.provideService(FileSystem.FileSystem, fs),
                  Effect.provideService(Path.Path, path),
                  Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                );
              } else
                yield* fs.remove(checked.path, { recursive: true }).pipe(
                  Effect.catch((firstError) =>
                    Effect.tryPromise({
                      try: () => makeTreeWritable(NodeFSP, checked.path),
                      catch: () => firstError,
                    }).pipe(Effect.andThen(fs.remove(checked.path, { recursive: true }))),
                  ),
                );
              const parent = path.dirname(checked.path);
              yield* removeEmptyWorkspaceContainer({
                checkoutPath: checked.path,
                managedRoots: context.managedRoots,
                projectPaths: context.projectPaths,
                otherRegisteredInsideParent: context.registered.some(
                  (entry) =>
                    entry.path !== null &&
                    contains(parent, entry.path) &&
                    entry.path !== checked.path,
                ),
                idleTarget: { id: parent, threads: [] },
              });
              if (
                checked.kind === "worktree" &&
                identity !== null &&
                commonDirKey !== null &&
                candidateBranches.size > 0
              ) {
                yield* repoMetadataLocks
                  .withLock(
                    commonDirKey,
                    Effect.gen(function* () {
                      const liveThreads = (yield* readThreads(true)).filter(
                        (thread) => thread.deletedAt === null,
                      );
                      const liveBranches = new Set<string>();
                      const projectRootById = new Map(
                        context.projectRows.map((project) => [
                          project.projectId,
                          project.workspaceRoot,
                        ]),
                      );
                      for (const thread of liveThreads) {
                        let matchedPrimaryBinding = false;
                        if (thread.workspace !== undefined) {
                          const resourcesById = new Map(
                            thread.workspace.resources.map((resource) => [resource.id, resource]),
                          );
                          for (const binding of thread.workspace.bindings) {
                            const resource = resourcesById.get(binding.resourceId);
                            if (!resource) continue;
                            if (binding.rootId === thread.workspace.primaryRootId) {
                              matchedPrimaryBinding = true;
                            }
                            if (
                              (yield* resolveCanonical(resource.identity.commonDir)) !==
                              commonDirKey
                            )
                              continue;
                            if (binding.launchBranch !== null) {
                              liveBranches.add(binding.launchBranch);
                            }
                            if (
                              binding.rootId === thread.workspace.primaryRootId &&
                              thread.branch !== null
                            ) {
                              liveBranches.add(thread.branch);
                            }
                          }
                        }
                        if (
                          !matchedPrimaryBinding &&
                          thread.branch !== null &&
                          candidateBranches.has(thread.branch)
                        ) {
                          const root =
                            thread.projectWorkspaceRoot ?? projectRootById.get(thread.projectId);
                          if (root !== undefined) {
                            const rootKey = yield* resolveCanonical(root);
                            let rootCommon = rootCommonByRoot.get(rootKey);
                            if (rootCommon === undefined) {
                              rootCommon = yield* git
                                .execute({
                                  operation: "ManagedWorktrees.residualLiveBranchRepo",
                                  cwd: root,
                                  args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
                                  allowNonZeroExit: true,
                                })
                                .pipe(
                                  Effect.flatMap((res) =>
                                    res.exitCode === 0 && res.stdout.trim() !== ""
                                      ? resolveCanonical(res.stdout.trim())
                                      : Effect.succeed(null),
                                  ),
                                  Effect.orElseSucceed(() => null),
                                );
                              rootCommonByRoot.set(rootKey, rootCommon);
                            }
                            if (rootCommon === commonDirKey) liveBranches.add(thread.branch);
                          }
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
                        if (
                          row.commonDir &&
                          row.branch &&
                          (yield* resolveCanonical(row.commonDir)) === commonDirKey
                        ) {
                          liveBranches.add(row.branch);
                        }
                      }
                      const liveSnapshots = yield* snapshots();
                      const liveThreadIds = new Set(liveThreads.map((thread) => thread.id));
                      for (const snapshot of liveSnapshots) {
                        if (!snapshot.threads.some((member) => liveThreadIds.has(member.id)))
                          continue;
                        for (const resource of snapshot.resources) {
                          if (
                            resource.branch !== null &&
                            (yield* resolveCanonical(resource.identity.commonDir)) === commonDirKey
                          )
                            liveBranches.add(resource.branch);
                        }
                      }
                      const remote = yield* git
                        .resolvePrimaryRemoteName(identity.commonDir)
                        .pipe(Effect.orElseSucceed(() => null));
                      const remoteDefaultBranch =
                        remote === null
                          ? null
                          : yield* git
                              .execute({
                                operation: "ManagedWorktrees.residualDefaultRef",
                                cwd: identity.commonDir,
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
                      for (const branch of candidateBranches) {
                        if (
                          isMainOrMasterBranch(branch) ||
                          (remoteDefaultBranch !== null && branch === remoteDefaultBranch) ||
                          liveBranches.has(branch)
                        )
                          continue;
                        const refState = yield* git.execute({
                          operation: "ManagedWorktrees.residualInspectBranch",
                          cwd: identity.commonDir,
                          args: [
                            "for-each-ref",
                            "--format=%(refname:strip=2)%00%(worktreepath)%00",
                            `refs/heads/${branch}`,
                          ],
                        });
                        const [name, worktreePath] = refState.stdout.split("\0");
                        if (name?.trim() !== branch || (worktreePath && worktreePath.trim() !== ""))
                          continue;
                        yield* git.deleteLocalBranch({
                          cwd: identity.commonDir,
                          refName: branch,
                          force: true,
                        });
                      }
                    }),
                  )
                  .pipe(
                    Effect.catch((cause) =>
                      Effect.logWarning("residual worktree branch cleanup failed", {
                        path: checked.path,
                        cause,
                      }),
                    ),
                  );
              }
              return "removed" as const;
            }),
          ),
        ),
      ).pipe(Effect.result);
      results.push(
        result._tag === "Success"
          ? {
              id: target.id,
              outcome: result.success,
              detail:
                result.success === "removed"
                  ? "Directory and all local files permanently deleted."
                  : "Directory is no longer a cleanup candidate. Refresh the list.",
            }
          : { id: target.id, outcome: "failed", detail: failure(result.failure).message },
      );
    }
    yield* Ref.update(residualResults, (previous) =>
      [
        ...previous.filter((entry) => !results.some((next) => next.id === entry.id)),
        ...results,
      ].slice(-200),
    );
    yield* Effect.logInfo("historical worktree cleanup", { results });
    return results;
  }, Effect.mapError(failure));
  return ManagedWorktrees.of({ list, remove, restore, listResiduals, removeResiduals });
});

export const layer = Layer.effect(ManagedWorktrees, make);
