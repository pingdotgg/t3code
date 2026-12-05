import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  RunId,
  VcsStatusLocalResult,
} from "@t3tools/contracts";
import {
  fileDisplayName,
  isAbsolutePath,
  isNetworkPath,
  isWindowsAbsolutePath,
  workspaceRelativeFilePath,
} from "@t3tools/shared/path";
import { toEpochMillis } from "effect/DateTime";
import { deriveThreadCheckpointSummaries } from "@t3tools/client-runtime/state/thread-checkpoints";
import {
  repositoryFilePath,
  turnChanges,
  type ThreadGitRepository,
} from "@t3tools/client-runtime/state/thread-repositories";
import {
  getReadyReviewCheckpoints,
  getReviewGitSectionId,
  getReviewSectionIdForCheckpoint,
} from "../review/reviewModel";

export type ThreadChangeSummary = {
  readonly sectionId: string;
  readonly kind: "working-tree" | "turn";
  readonly repositoryCwd?: string;
  readonly count: number;
  readonly additions: number;
  readonly deletions: number;
};

type CheckpointProjection = Pick<
  OrchestrationV2ThreadProjection,
  "checkpoints" | "checkpointScopes"
>;

type ThreadGitStatus = Pick<VcsStatusLocalResult, "isRepo" | "workingTree">;

type TrackedThreadWorktree = {
  readonly cwd: string;
  readonly status: ThreadGitStatus;
};

export function threadHasWorkingTreeChanges(status: ThreadGitStatus): boolean {
  return status.isRepo && status.workingTree.files.length > 0;
}

/** Reads only as far as the first dirty checkout, with earlier checkouts still observed. */
export function findDirtyTrackedThreadWorktree(
  repositories: ReadonlyArray<Pick<ThreadGitRepository, "cwd">>,
  threadCwd: string,
  threadRepositoryRoot: string | undefined,
  readStatus: (cwd: string) => ThreadGitStatus | "pending" | null,
): TrackedThreadWorktree | "pending" | null {
  const seen = new Set([threadCwd, threadRepositoryRoot]);
  let pending = false;
  for (const { cwd } of repositories) {
    if (seen.has(cwd)) continue;
    seen.add(cwd);
    const status = readStatus(cwd);
    if (status === "pending") {
      pending = true;
      continue;
    }
    if (
      status === null ||
      (status.workingTree.rootPath === threadRepositoryRoot && threadRepositoryRoot !== undefined)
    ) {
      continue;
    }
    if (threadHasWorkingTreeChanges(status)) return { cwd, status };
  }
  return pending ? "pending" : null;
}

export function resolveThreadChangeSummary(
  gitStatus: ThreadGitStatus | null,
  projection: CheckpointProjection | null,
  trackedWorktree: TrackedThreadWorktree | "pending" | null = null,
): ThreadChangeSummary | null {
  if (!gitStatus) return null;
  const rootHasChanges = threadHasWorkingTreeChanges(gitStatus);
  if (!rootHasChanges && trackedWorktree === "pending") return null;
  const repository = rootHasChanges || trackedWorktree === "pending" ? null : trackedWorktree;
  if (rootHasChanges || repository) {
    const { files, insertions, deletions } = (repository?.status ?? gitStatus).workingTree;
    return {
      sectionId: getReviewGitSectionId("working-tree", repository?.cwd),
      kind: "working-tree",
      ...(repository ? { repositoryCwd: repository.cwd } : {}),
      count: files.length,
      additions: insertions,
      deletions,
    };
  }

  if (!projection) return null;
  const checkpoints = getReadyReviewCheckpoints(
    deriveThreadCheckpointSummaries({ ...projection, messages: [] }),
  );
  for (const checkpoint of checkpoints) {
    const { totals } = turnChanges(checkpoint);
    if (totals.count > 0) {
      return { sectionId: getReviewSectionIdForCheckpoint(checkpoint), kind: "turn", ...totals };
    }
  }
  return null;
}

export type ThreadTurnChangeFile = {
  readonly path: string;
  readonly reviewPath?: string;
};

export type ThreadTurnChangeGroup = {
  readonly id: string;
  readonly name: string;
  readonly files: ReadonlyArray<ThreadTurnChangeFile>;
};

export type ThreadTurnChangeSummary = {
  readonly runId: RunId;
  readonly sectionId: string | null;
  readonly count: number;
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly groups: ReadonlyArray<ThreadTurnChangeGroup>;
};

export type ObservedFileChange = Extract<OrchestrationV2TurnItem, { readonly type: "file_change" }>;
type ObservedScope = { readonly id: string; readonly name: string; readonly cwd: string };

function observedPath(value: string, workspaceRoot: string | null): string | null {
  if (!value || /[\u0000\r\n]/.test(value) || /^[A-Za-z][\w-]* result$/.test(value)) return null;
  if (value.startsWith("~/") || value.startsWith("~\\") || isNetworkPath(value)) return null;

  const source =
    workspaceRoot && !isAbsolutePath(value)
      ? workspaceRoot.replace(/[/\\]+$/, "") + "/" + value
      : value;
  const path = isWindowsAbsolutePath(source) ? source.replaceAll("\\", "/") : source;
  if (isNetworkPath(path)) return null;
  const root = path.startsWith("/") ? "/" : "";
  const normalized: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "..") {
      if (!normalized.length || /^[A-Za-z]:$/.test(normalized.at(-1) ?? "")) return null;
      normalized.pop();
    } else if (segment !== "" && segment !== ".") {
      normalized.push(segment);
    }
  }
  return normalized.length > 0 ? root + normalized.join("/") : null;
}

function scopedFile(
  file: string,
  workspaceRoot: string | null,
  scopes: ReadonlyArray<ObservedScope>,
): { readonly scope: ObservedScope; readonly path: string } | null {
  const canonical = observedPath(file, workspaceRoot);
  if (canonical === null) return null;
  for (const scope of scopes) {
    const relative = workspaceRelativeFilePath(canonical, scope.cwd);
    if (relative !== null && relative !== ".") return { scope, path: relative };
  }
  if (isAbsolutePath(canonical) && workspaceRoot !== null) return null;
  return { scope: { id: ".", name: "", cwd: "" }, path: canonical };
}

function observedPathKey(path: string, scope: ObservedScope): string {
  return isWindowsAbsolutePath(scope.cwd) ? path.toLowerCase() : path;
}

type CheckpointTurnChangesState = {
  readonly summaries: ReadonlyMap<RunId, ThreadTurnChangeSummary>;
  readonly recordedRuns: ReadonlySet<RunId>;
  readonly capturedGroupsByRun: ReadonlyMap<RunId, ReadonlySet<string>>;
  readonly orderedScopes: ReadonlyArray<ObservedScope>;
};

function deriveCheckpointTurnChanges(
  projection: CheckpointProjection | null,
  workspaceRoot: string | null,
): CheckpointTurnChangesState {
  const summaries = new Map<RunId, ThreadTurnChangeSummary>();
  const recordedRuns = new Set<RunId>();
  const processedRuns = new Set<RunId>();
  const capturedGroupsByRun = new Map<RunId, Set<string>>();
  const failedRepositoryRuns = new Set<RunId>();
  const rootName = workspaceRoot ? fileDisplayName(workspaceRoot) : "";
  if (projection !== null) {
    const groupByScope = new Map(
      projection.checkpointScopes.map((scope) => [scope.id, scope.repositoryPath ?? "."]),
    );
    for (const { runId, scopeId, appRunOrdinal, status } of projection.checkpoints) {
      if (runId === null) continue;
      const groupId = appRunOrdinal === null ? groupByScope.get(scopeId) : ".";
      if (groupId === undefined) continue;
      if (status !== "ready") {
        if (groupId !== ".") failedRepositoryRuns.add(runId);
        continue;
      }
      let ids = capturedGroupsByRun.get(runId);
      if (ids === undefined) {
        ids = new Set();
        capturedGroupsByRun.set(runId, ids);
      }
      ids.add(groupId);
    }
    for (const checkpoint of getReadyReviewCheckpoints(
      deriveThreadCheckpointSummaries({ ...projection, messages: [] }),
    )) {
      const { runId } = checkpoint;
      if (processedRuns.has(runId)) continue;
      processedRuns.add(runId);
      const { totals, rootFiles, repositories } = turnChanges(checkpoint);
      const capturedGroups = capturedGroupsByRun.get(runId);
      const baselineMissing = repositories.filter((repository) => repository.baselineMissing);
      for (const { repositoryPath } of baselineMissing) capturedGroups?.delete(repositoryPath);
      const incomplete =
        checkpoint.status === "error" ||
        checkpoint.status === "stale" ||
        failedRepositoryRuns.has(runId) ||
        baselineMissing.length > 0;
      if (!incomplete && checkpoint.status === "ready") recordedRuns.add(runId);
      if (totals.count === 0) continue;
      summaries.set(runId, {
        runId,
        sectionId: getReviewSectionIdForCheckpoint(checkpoint),
        count: totals.count,
        additions: incomplete ? null : totals.additions,
        deletions: incomplete ? null : totals.deletions,
        groups: [
          ...(rootFiles.length
            ? [
                {
                  id: ".",
                  name: rootName,
                  files: rootFiles.map(({ path }) => ({ path, reviewPath: path })),
                },
              ]
            : []),
          ...repositories
            .filter(({ files }) => files.length > 0)
            .map((repository) => ({
              id: repository.repositoryPath,
              name: repository.name,
              files: repository.files.map(({ path }) => ({
                path,
                ...(repository.relativePath === undefined
                  ? {}
                  : { reviewPath: repositoryFilePath(repository.relativePath, path) }),
              })),
            })),
        ],
      });
    }
  }

  const orderedScopes = (projection?.checkpointScopes ?? [])
    .filter((scope) => scope.repositoryPath !== undefined && scope.cwd !== workspaceRoot)
    .map((scope) => ({
      id: scope.repositoryPath ?? scope.cwd,
      name: scope.label ?? fileDisplayName(scope.cwd),
      cwd: scope.cwd,
    }));
  if (workspaceRoot !== null) {
    orderedScopes.push({ id: ".", name: rootName, cwd: workspaceRoot });
  }
  orderedScopes.sort((left, right) => right.cwd.length - left.cwd.length);

  return { summaries, recordedRuns, capturedGroupsByRun, orderedScopes };
}

function mergeObservedFileChanges(
  state: CheckpointTurnChangesState,
  observedItems: ReadonlyArray<ObservedFileChange>,
  workspaceRoot: string | null,
): ReadonlyMap<RunId, ThreadTurnChangeSummary> {
  if (observedItems.length === 0) return state.summaries;

  const { recordedRuns, capturedGroupsByRun, orderedScopes } = state;
  const observedByRun = new Map<
    RunId,
    Map<string, { name: string; files: Map<string, ThreadTurnChangeFile> }>
  >();
  const latestItems = new Map<ObservedFileChange["id"], ObservedFileChange>();
  for (const item of observedItems) {
    if (item.runId === null || recordedRuns.has(item.runId)) continue;
    const existing = latestItems.get(item.id);
    if (
      existing === undefined ||
      toEpochMillis(item.updatedAt) >= toEpochMillis(existing.updatedAt)
    ) {
      latestItems.set(item.id, item);
    }
  }

  for (const item of [...latestItems.values()].sort(
    (left, right) => left.ordinal - right.ordinal,
  )) {
    if (item.runId === null || item.status !== "completed") continue;
    const changes = item.changes?.length ? item.changes : [{ path: item.fileName }];
    let groups = observedByRun.get(item.runId);
    for (const change of changes) {
      const target = scopedFile(change.path, workspaceRoot, orderedScopes);
      if (target === null) continue;
      groups ??= new Map();
      if ("oldPath" in change && change.oldPath !== undefined) {
        const previous = scopedFile(change.oldPath, workspaceRoot, orderedScopes);
        if (previous !== null) {
          groups
            .get(previous.scope.id)
            ?.files.delete(observedPathKey(previous.path, previous.scope));
        }
      }
      let group = groups.get(target.scope.id);
      if (group === undefined) {
        group = { name: target.scope.name, files: new Map() };
        groups.set(target.scope.id, group);
      }
      group.files.set(observedPathKey(target.path, target.scope), { path: target.path });
    }
    if (groups !== undefined) observedByRun.set(item.runId, groups);
  }

  if (observedByRun.size === 0) return state.summaries;

  const summaries = new Map(state.summaries);
  for (const [runId, observedGroups] of observedByRun) {
    const recorded = summaries.get(runId);
    const groups = recorded?.groups.slice() ?? [];
    let count = recorded?.count ?? 0;
    const recordedGroupIds = new Set([
      ...(capturedGroupsByRun.get(runId) ?? []),
      ...groups.map(({ id }) => id),
    ]);
    for (const [id, group] of observedGroups) {
      if (recordedGroupIds.has(id)) continue;
      if (group.files.size === 0) continue;
      const files = [...group.files.values()].sort((left, right) =>
        left.path.localeCompare(right.path),
      );
      groups.push({ id, name: group.name, files });
      count += files.length;
    }
    if (count === 0 || count === recorded?.count) continue;
    summaries.set(runId, {
      runId,
      sectionId: recorded?.sectionId ?? null,
      count,
      additions: null,
      deletions: null,
      groups,
    });
  }
  return summaries;
}

export function deriveThreadTurnChangeSummaries(input: {
  readonly projection: CheckpointProjection | null;
  readonly observedItems: ReadonlyArray<ObservedFileChange>;
  readonly workspaceRoot: string | null;
}): ReadonlyMap<RunId, ThreadTurnChangeSummary> {
  return mergeObservedFileChanges(
    deriveCheckpointTurnChanges(input.projection, input.workspaceRoot),
    input.observedItems,
    input.workspaceRoot,
  );
}

function sameObservedItems(
  left: ReadonlyArray<ObservedFileChange>,
  right: ReadonlyArray<ObservedFileChange>,
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function turnChangeSummaryEqual(left: ThreadTurnChangeSummary, right: ThreadTurnChangeSummary) {
  return (
    left.sectionId === right.sectionId &&
    left.count === right.count &&
    left.additions === right.additions &&
    left.deletions === right.deletions &&
    left.groups.length === right.groups.length &&
    left.groups.every((group, index) => {
      const other = right.groups[index]!;
      return (
        group.id === other.id &&
        group.name === other.name &&
        group.files.length === other.files.length &&
        group.files.every(
          (file, fileIndex) =>
            file.path === other.files[fileIndex]!.path &&
            file.reviewPath === other.files[fileIndex]!.reviewPath,
        )
      );
    })
  );
}

export function createThreadTurnChangesCache() {
  let initialized = false;
  let previous: ReadonlyMap<RunId, ThreadTurnChangeSummary> = new Map();
  let lastCheckpoints: CheckpointProjection["checkpoints"] | undefined;
  let lastCheckpointScopes: CheckpointProjection["checkpointScopes"] | undefined;
  let lastWorkspaceRoot: string | null = null;
  let lastObservedItems: ReadonlyArray<ObservedFileChange> = [];
  let checkpointState: CheckpointTurnChangesState | null = null;
  return (input: Parameters<typeof deriveThreadTurnChangeSummaries>[0]) => {
    const checkpoints = input.projection?.checkpoints;
    const checkpointScopes = input.projection?.checkpointScopes;
    const checkpointInputsSame =
      checkpointState !== null &&
      checkpoints === lastCheckpoints &&
      checkpointScopes === lastCheckpointScopes &&
      input.workspaceRoot === lastWorkspaceRoot;
    if (
      initialized &&
      checkpointInputsSame &&
      sameObservedItems(lastObservedItems, input.observedItems)
    ) {
      return previous;
    }
    if (!checkpointInputsSame) {
      checkpointState = deriveCheckpointTurnChanges(input.projection, input.workspaceRoot);
      lastCheckpoints = checkpoints;
      lastCheckpointScopes = checkpointScopes;
      lastWorkspaceRoot = input.workspaceRoot;
    }
    lastObservedItems = input.observedItems;
    initialized = true;
    const next = mergeObservedFileChanges(
      checkpointState!,
      input.observedItems,
      input.workspaceRoot,
    );
    let same = previous.size === next.size;
    const stable = new Map<RunId, ThreadTurnChangeSummary>();
    for (const [runId, summary] of next) {
      const existing = previous.get(runId);
      if (existing && turnChangeSummaryEqual(existing, summary)) {
        stable.set(runId, existing);
      } else {
        stable.set(runId, summary);
        same = false;
      }
    }
    if (!same) previous = stable;
    return previous;
  };
}
