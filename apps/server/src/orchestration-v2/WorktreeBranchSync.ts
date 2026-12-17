import { CommandId } from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { forkParked } from "../serverActivation.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export interface WorktreeBranchSyncDependencies {
  readonly listLocalBranchNames: GitWorkflowService.GitWorkflowService["Service"]["listLocalBranchNames"];
  readonly currentBranch: GitWorkflowService.GitWorkflowService["Service"]["currentBranch"];
  readonly branchChanges: Stream.Stream<{ readonly cwd: string; readonly refName: string | null }>;
}

const makeReconcileWith = Effect.fn("WorktreeBranchSync.makeReconcileWith")(function* (
  currentBranch: WorktreeBranchSyncDependencies["currentBranch"],
  listLocalBranchNames: WorktreeBranchSyncDependencies["listLocalBranchNames"],
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const fs = yield* FileSystem.FileSystem;
  const opts = { concurrency: 16 };
  return Effect.fn("WorktreeBranchSync.reconcile")(function* (input: {
    readonly cwd: string;
    readonly refName: string | null;
  }) {
    if (input.refName === null) return;
    const paths = yield* projections.getThreadWorktreePaths({ includeArchived: false });
    const matchingPaths = new Set<string>();
    yield* Effect.forEach(
      new Set(paths.map((thread) => thread.worktreePath)),
      // Per-path loop; reconcile owns the span.
      Effect.fnUntraced(function* (worktreePath) {
        const realPath =
          worktreePath === input.cwd
            ? worktreePath
            : yield* fs.realPath(worktreePath).pipe(Effect.orElseSucceed(() => null));
        if (realPath === input.cwd) matchingPaths.add(worktreePath);
      }),
      opts,
    );
    const matchingThreads = new Map(
      paths
        .filter((thread) => matchingPaths.has(thread.worktreePath))
        .map((thread) => [thread.threadId, thread.worktreePath]),
    );
    if (matchingThreads.size === 0) return;
    const rows = yield* Effect.forEach(matchingThreads.keys(), projections.getThreadShell, opts);
    const live = rows.flatMap((t) => (t !== null && t.deletedAt === null ? [t] : []));
    const sharing = live.filter(
      (thread) =>
        (thread.activeRunId !== null || thread.latestRunId === null) &&
        thread.archivedAt === null &&
        thread.settledAt === null &&
        thread.settledOverride !== "settled" &&
        thread.worktreePath === matchingThreads.get(thread.id) &&
        thread.branch !== input.refName,
    );
    // Same order as the shell snapshot: each update stamps updatedAt, so this keeps recency order.
    sharing.sort(
      (a, b) =>
        Number(a.archivedAt !== null) - Number(b.archivedAt !== null) ||
        DateTime.toEpochMillis(a.updatedAt) - DateTime.toEpochMillis(b.updatedAt) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    if (sharing.length === 0) return;
    // Status events may queue behind a generated rename or another checkout.
    if ((yield* currentBranch(input.cwd)) !== input.refName) return;
    const localBranches = new Set(yield* listLocalBranchNames(input.cwd));
    for (const thread of sharing) {
      // A checkout keeps the old branch; only a removed ref can be a rename.
      if (thread.branch !== null && localBranches.has(thread.branch)) continue;
      yield* threads
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(yield* randomUuidV4),
          threadId: thread.id,
          branch: input.refName,
          expectedBranch: thread.branch,
          expectedWorktreePath: thread.worktreePath,
        })
        .pipe(
          Effect.catchTags({
            OrchestratorDispatchError: (cause) =>
              Effect.logWarning("Worktree branch update was rejected", {
                threadId: thread.id,
                cause,
              }),
          }),
        );
    }
  });
});

export const makeReconcile = Effect.flatMap(GitWorkflowService.GitWorkflowService, (git) =>
  makeReconcileWith(
    (cwd) => git.currentBranch(cwd),
    (cwd) => git.listLocalBranchNames(cwd),
  ),
);

export const layerWith = (dependencies: WorktreeBranchSyncDependencies) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const reconcile = yield* makeReconcileWith(
        dependencies.currentBranch,
        dependencies.listLocalBranchNames,
      );
      // Each update waits on its thread's lock, so a busy thread delays only its own worktree.
      const worktrees = yield* KeyedLock.makeRunner<string>();
      yield* forkParked(
        Stream.runForEach(dependencies.branchChanges, (input) =>
          worktrees.run(
            input.cwd,
            reconcile(input).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to reconcile worktree branch", { cwd: input.cwd, cause }),
              ),
            ),
          ),
        ),
      );
    }),
  );

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const git = yield* GitWorkflowService.GitWorkflowService;
    return layerWith({
      currentBranch: (cwd) => git.currentBranch(cwd),
      listLocalBranchNames: (cwd) => git.listLocalBranchNames(cwd),
      branchChanges: broadcaster.streamBranchChanges,
    });
  }),
);
