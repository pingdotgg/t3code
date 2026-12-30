import type {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  MessageId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2CheckpointFileTotals,
  type OrchestrationV2ThreadProjection,
  RUN_STOPPED_BY_USER_REASON,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import { needsWorkspaceBasenameLookup } from "../workspaceBasenameLookup.ts";
import {
  deriveTurnRepositoryChanges,
  isRelativePathInsideFolder,
  repositoryCheckpointScopeIds,
  repositoryFilePath,
  type TurnRepositoryChanges,
} from "./threadRepositories.ts";
import {
  turnItemIsWorkspacePreparation,
  turnItemIsWithdrawnReply,
} from "./turnItemPresentation.ts";

/** Only skip confirmation if the rewind removes a single prompt stopped before the agent acted. */
export function canEditStoppedPromptDirectly(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems" | "checkpoints">,
  turnCount: number,
  messageId: MessageId,
): boolean {
  const [run, other] = projection.runs.filter(
    (candidate) => candidate.ordinal > turnCount && candidate.status !== "rolled_back",
  );
  if (
    !run ||
    other ||
    run.userMessageId !== messageId ||
    (run.status !== "interrupted" && run.status !== "cancelled")
  )
    return false;

  let stoppedByUser = false;
  let foundPrompt = false;
  for (const item of projection.turnItems) {
    if (item.runId !== run.id) continue;
    if (item.deferredWork) return false;
    if (item.type === "user_message") {
      if (item.messageId !== messageId) return false;
      foundPrompt = true;
      continue;
    }
    if (
      item.type === "run_interrupt_result" ||
      item.type === "checkpoint" ||
      item.type === "reasoning" ||
      turnItemIsWorkspacePreparation(item) ||
      turnItemIsWithdrawnReply(item)
    )
      continue;
    if (
      item.type !== "run_interrupt_request" ||
      item.status !== "completed" ||
      item.stoppedBy ||
      item.message !== RUN_STOPPED_BY_USER_REASON
    )
      return false;
    stoppedByUser = true;
  }

  if (!foundPrompt || !stoppedByUser) return false;
  return !projection.checkpoints.some(
    (checkpoint) =>
      checkpoint.runId === run.id &&
      (checkpoint.files.length > 0 || (checkpoint.filesTotal?.count ?? 0) > 0),
  );
}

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
    return [
      {
        checkpointId: checkpoint.id,
        scopeId: checkpoint.scopeId,
        runId: checkpoint.runId,
        checkpointTurnCount: checkpoint.appRunOrdinal,
        checkpointRef: checkpoint.ref,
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
  // Links resolve in the thread's folder, so a repository outside it neither matches nor hides one.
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
 */
export function findLatestTurnChangingFile<
  Summary extends Pick<ThreadCheckpointSummary, "files" | "filesTotal"> & {
    readonly repositories?: ReadonlyArray<
      Pick<TurnRepositoryChanges, "cwd" | "relativePath" | "files" | "filesTotal">
    >;
  },
>(
  summaries: ReadonlyArray<Summary>,
  writtenPath: string,
): { readonly summary: Summary; readonly path: string } | null {
  // Checkpoints list `src/foo.ts`; a link can say `./src/foo.ts`.
  const linkPath = writtenPath.replace(/^(?:\.\/)+/, "");
  for (let index = summaries.length - 1; index >= 0; index--) {
    const summary = summaries[index]!;
    const { paths, truncated } = changedPathsOf(summary);
    let found: ReadonlyArray<string> = [];
    if (paths.has(linkPath)) found = [linkPath];
    else if (needsWorkspaceBasenameLookup(linkPath)) {
      const suffix = `/${linkPath}`;
      const matches: Array<string> = [];
      for (const changed of paths) if (changed.endsWith(suffix)) matches.push(changed);
      found = matches;
    }
    const [path] = found;
    if (found.length === 1 && path !== undefined && (path === linkPath || !truncated)) {
      return { summary, path };
    }
    // Never fall back to an older turn past an ambiguous or incomplete one.
    if (found.length > 0 || truncated) return null;
  }
  return null;
}
