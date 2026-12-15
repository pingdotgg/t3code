import { CommandId } from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { forkParked } from "../serverActivation.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export interface WorktreeBranchSyncDependencies {
  readonly currentBranch: GitWorkflowService.GitWorkflowService["Service"]["currentBranch"];
  readonly branchChanges: Stream.Stream<{ readonly cwd: string; readonly refName: string | null }>;
}

const makeReconcileWith = Effect.fn("WorktreeBranchSync.makeReconcileWith")(function* (
  currentBranch: WorktreeBranchSyncDependencies["currentBranch"],
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const fs = yield* FileSystem.FileSystem;
  // A path that fails to resolve may be a worktree still being created, so only successes are kept.
  const cache = yield* Cache.makeWith((path: string) => fs.realPath(path), {
    capacity: 2_048,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.seconds(30) : Duration.zero),
  });
  const realPath = (path: string, refresh = false) =>
    (refresh ? Cache.refresh(cache, path) : Cache.get(cache, path)).pipe(
      Effect.orElseSucceed(() => null),
    );
  const opts = { concurrency: 16 };
  return Effect.fn("WorktreeBranchSync.reconcile")(function* (input: {
    readonly cwd: string;
    readonly refName: string | null;
  }) {
    if (input.refName === null) return;
    const paths = yield* projections.getThreadWorktreePaths({ includeArchived: true });
    const matchingPaths = new Set<string>();
    yield* Effect.forEach(
      new Set(paths.map((thread) => thread.worktreePath)),
      // Per-path loop; reconcile owns the span.
      Effect.fnUntraced(function* (worktreePath) {
        const resolved = worktreePath === input.cwd ? worktreePath : yield* realPath(worktreePath);
        if (resolved === input.cwd) matchingPaths.add(worktreePath);
      }),
      opts,
    );
    const matchingThreads = new Map(
      paths
        .filter((thread) => matchingPaths.has(thread.worktreePath))
        .map((thread) => [thread.threadId, thread.worktreePath]),
    );
    if (matchingThreads.size === 0) return;
    const rows = yield* Effect.forEach(matchingThreads.keys(), projections.findThread, opts);
    const live = rows.flatMap((t) => (t !== null && t.deletedAt === null ? [t] : []));
    const sharing = live.filter(
      (thread) =>
        thread.worktreePath === matchingThreads.get(thread.id) && thread.branch !== input.refName,
    );
    sharing.sort(
      (a, b) =>
        Number(a.archivedAt !== null) - Number(b.archivedAt !== null) || a.id.localeCompare(b.id),
    );
    if (sharing.length === 0) return;
    // Status events may queue behind a generated rename or another checkout.
    if ((yield* currentBranch(input.cwd)) !== input.refName) return;
    for (const thread of sharing) {
      if (
        thread.worktreePath !== null &&
        thread.worktreePath !== input.cwd &&
        (yield* realPath(thread.worktreePath, true)) !== input.cwd
      )
        continue;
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
  makeReconcileWith((cwd) => git.currentBranch(cwd)),
);

export const layerWith = (dependencies: WorktreeBranchSyncDependencies) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const reconcile = yield* makeReconcileWith(dependencies.currentBranch);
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
      branchChanges: broadcaster.streamBranchChanges,
    });
  }),
);
