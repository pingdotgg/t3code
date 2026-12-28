import type {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  MessageId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2CheckpointFileTotals,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  isAbsolutePath,
  resolveWorkspaceFilePath,
  workspaceRelativeFilePath,
} from "@t3tools/shared/path";
import * as DateTime from "effect/DateTime";

import type { ThreadFolders } from "../threadWorkingDirectory.ts";
import { needsWorkspaceBasenameLookup } from "../workspaceBasenameLookup.ts";
import {
  deriveTurnRepositoryChanges,
  isRelativePathInsideFolder,
  repositoryCheckpointScopeIds,
  repositoryFilePath,
  type TurnRepositoryChanges,
} from "./threadRepositories.ts";

export function findRevertCheckpoint(
  projection:
    | Pick<OrchestrationV2ThreadProjection, "checkpoints" | "checkpointScopes">
    | null
    | undefined,
  turnCount: number | undefined,
) {
  if (projection == null || turnCount === undefined) return undefined;
  const repositories = repositoryCheckpointScopeIds(projection.checkpointScopes);
  return projection.checkpoints.findLast(
    (checkpoint) =>
      !repositories.has(checkpoint.scopeId) &&
      checkpoint.status !== "stale" &&
      (checkpoint.appRunOrdinal === turnCount ||
        (checkpoint.appRunOrdinal === null &&
          checkpoint.ordinalWithinScope === turnCount &&
          (turnCount === 0 || checkpoint.conversationOnly === true))),
  );
}

export interface ThreadCheckpointSummary {
  readonly checkpointId?: CheckpointId;
  readonly scopeId?: CheckpointScopeId;
  readonly runId: RunId;
  readonly checkpointTurnCount: number;
  readonly checkpointRef: CheckpointRef;
  /** The folder used by the turn, which can differ from the thread's saved starting folder. */
  readonly cwd?: string;
  readonly status: "ready" | "missing" | "error" | "stale";
  /** A prefix of the changed files when `filesTotal` is set; see `changedFileTotals`. */
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly kind: string;
    readonly additions: number;
    readonly deletions: number;
  }>;
  readonly filesTotal?: OrchestrationV2CheckpointFileTotals;
  /**
   * Tracked repositories this turn changed, by name; set only when there are any. `files` above
   * stays the thread folder's own, so a turn can have repositories while `status` is `missing`.
   */
  readonly repositories?: ReadonlyArray<TurnRepositoryChanges>;
  readonly assistantMessageId: MessageId | null;
  readonly completedAt: string;
}

export function deriveThreadCheckpointSummaries(
  projection: Pick<OrchestrationV2ThreadProjection, "checkpoints" | "messages"> &
    Partial<Pick<OrchestrationV2ThreadProjection, "checkpointScopes">>,
): ReadonlyArray<ThreadCheckpointSummary> {
  const repositoriesByRun =
    projection.checkpointScopes === undefined
      ? undefined
      : deriveTurnRepositoryChanges({
          checkpoints: projection.checkpoints,
          checkpointScopes: projection.checkpointScopes,
        });
  const checkpointCwds = new Map(
    (projection.checkpointScopes ?? []).map((scope) => [scope.id, scope.cwd] as const),
  );
  let assistantMessageIdsByRun: Map<RunId, MessageId | null | undefined> | undefined;
  let nextMessageIndex = -1;
  return projection.checkpoints.flatMap((checkpoint) => {
    // A revert keeps the checkpoints of the turns it discarded, marked stale.
    if (
      checkpoint.appRunOrdinal === null ||
      checkpoint.runId === null ||
      checkpoint.status === "stale"
    )
      return [];
    const messages = projection.messages;
    if (assistantMessageIdsByRun === undefined) {
      assistantMessageIdsByRun = new Map();
      for (const entry of projection.checkpoints) {
        if (entry.appRunOrdinal !== null && entry.runId !== null) {
          assistantMessageIdsByRun.set(entry.runId, undefined);
        }
      }
      nextMessageIndex = messages.length - 1;
    }
    // Resume the reverse scan only as far as this checkpoint needs. Recent
    // checkpoints must not force a traversal of unrelated older history.
    while (nextMessageIndex >= 0 && assistantMessageIdsByRun.get(checkpoint.runId) === undefined) {
      const message = messages[nextMessageIndex--]!;
      const { runId, role } = message;
      if (
        role === "assistant" &&
        runId !== null &&
        assistantMessageIdsByRun.has(runId) &&
        assistantMessageIdsByRun.get(runId) === undefined
      ) {
        assistantMessageIdsByRun.set(runId, message.id ?? null);
      }
    }
    const assistantMessageId = assistantMessageIdsByRun.get(checkpoint.runId) ?? null;
    const repositories = repositoriesByRun?.get(checkpoint.runId);
    const cwd = checkpointCwds.get(checkpoint.scopeId);
    return [
      {
        checkpointId: checkpoint.id,
        scopeId: checkpoint.scopeId,
        runId: checkpoint.runId,
        checkpointTurnCount: checkpoint.appRunOrdinal,
        checkpointRef: checkpoint.ref,
        ...(cwd === undefined ? {} : { cwd }),
        status: checkpoint.status,
        files: checkpoint.files,
        ...(checkpoint.filesTotal === undefined ? {} : { filesTotal: checkpoint.filesTotal }),
        ...(repositories === undefined ? {} : { repositories }),
        assistantMessageId,
        completedAt: DateTime.formatIso(checkpoint.capturedAt),
      },
    ];
  });
}

interface ChangedPaths {
  readonly paths: ReadonlySet<string>;
  /** A turn that lists only some of its files can hide another file with the same name. */
  readonly truncated: boolean;
}

// Every file link in every mounted reply asks; a checkpoint summary never changes once it lands.
const changedPathsBySummary = new WeakMap<object, ChangedPaths>();

function changedPathsOf(
  summary: Pick<ThreadCheckpointSummary, "files" | "filesTotal"> & {
    readonly repositories?: ReadonlyArray<
      Pick<TurnRepositoryChanges, "cwd" | "relativePath" | "files" | "filesTotal">
    >;
  },
): ChangedPaths {
  const cached = changedPathsBySummary.get(summary);
  if (cached !== undefined) return cached;
  // Links resolve in the thread's checkout, so a repository outside it neither matches nor hides one.
  const repositories = (summary.repositories ?? []).filter(
    (repository): repository is typeof repository & { readonly relativePath: string } =>
      repository.relativePath !== undefined &&
      isRelativePathInsideFolder(repository.relativePath, repository.cwd),
  );
  const changed: ChangedPaths = {
    paths: new Set([
      ...summary.files.map((file) => file.path),
      ...repositories.flatMap(({ relativePath, files }) =>
        files.map((file) => repositoryFilePath(relativePath, file.path)),
      ),
    ]),
    truncated:
      summary.filesTotal !== undefined ||
      repositories.some((repository) => repository.filesTotal !== undefined),
  };
  changedPathsBySummary.set(summary, changed);
  return changed;
}

/**
 * The latest turn that changed a chat file link's path, and that file's path in its diff. A bare
 * name (`user.ts`) can mean a file anywhere in the tree, as the files viewer reads it, so it counts
 * when exactly one changed file ends with it; a path must match exactly, less any leading `./`.
 * Links count from `thread`'s working directory, checkpoints from the root of its checkout.
 */
export function findLatestTurnChangingFile<
  Summary extends Pick<ThreadCheckpointSummary, "files" | "filesTotal"> & {
    readonly cwd?: string;
    readonly repositories?: ReadonlyArray<
      Pick<TurnRepositoryChanges, "cwd" | "relativePath" | "files" | "filesTotal">
    >;
  },
>(
  summaries: ReadonlyArray<Summary>,
  writtenPath: string,
  thread?: ThreadFolders | null,
): { readonly summary: Summary; readonly path: string } | null {
  // Checkpoints list `src/foo.ts`; a link can say `./src/foo.ts`.
  const written = writtenPath.replace(/^(?:\.\/)+/, "");
  let linkPath = written;
  let folder = "";
  if (thread?.workingDirectory !== undefined) {
    const { workingDirectory, worktreePath } = thread;
    const counted = workspaceRelativeFilePath(
      resolveWorkspaceFilePath(written, workingDirectory),
      worktreePath,
    );
    if (counted === null) return null;
    folder = `${workspaceRelativeFilePath(workingDirectory, worktreePath)}/`;
    linkPath = counted;
  } else if (isAbsolutePath(written)) {
    const counted = workspaceRelativeFilePath(written, thread?.worktreePath);
    if (counted === null) return null;
    linkPath = counted;
  }
  for (let index = summaries.length - 1; index >= 0; index--) {
    const summary = summaries[index]!;
    const { paths, truncated } = changedPathsOf(summary);
    let summaryLinkPath = linkPath;
    let summaryFolder = folder;
    if (
      summary.cwd !== undefined &&
      thread?.workingDirectory !== undefined &&
      thread.worktreePath !== null &&
      !isAbsolutePath(written)
    ) {
      const counted = workspaceRelativeFilePath(
        resolveWorkspaceFilePath(written, summary.cwd),
        thread.worktreePath,
      );
      if (counted !== null) {
        summaryLinkPath = counted;
        summaryFolder = `${workspaceRelativeFilePath(summary.cwd, thread.worktreePath)}/`;
      }
    }
    let found: ReadonlyArray<string> = [];
    if (paths.has(summaryLinkPath)) found = [summaryLinkPath];
    else if (needsWorkspaceBasenameLookup(written)) {
      const suffix = `/${written}`;
      const matches: Array<string> = [];
      for (const changed of paths)
        if (changed.startsWith(summaryFolder) && changed.endsWith(suffix)) matches.push(changed);
      found = matches;
    }
    const [path] = found;
    if (found.length === 1 && path !== undefined && (path === summaryLinkPath || !truncated)) {
      return { summary, path };
    }
    // Never fall back to an older turn past an ambiguous or incomplete one.
    if (found.length > 0 || truncated) return null;
  }
  return null;
}
