import { CommandId, type ThreadId } from "@t3tools/contracts";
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
  readonly currentBranch: GitWorkflowService.GitWorkflowService["Service"]["currentBranch"];
  readonly branchChanges: Stream.Stream<{ readonly cwd: string; readonly refName: string | null }>;
}

const makeWith = Effect.fn("WorktreeBranchSync.makeWith")(function* (
  currentBranch: WorktreeBranchSyncDependencies["currentBranch"],
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const fs = yield* FileSystem.FileSystem;
  const opts = { concurrency: 16 };
  const reconcileThreads = Effect.fn("WorktreeBranchSync.reconcileThreads")(function* (
    input: { readonly cwd: string; readonly refName: string | null },
    matchingThreads: ReadonlyMap<ThreadId, string>,
  ) {
    if (input.refName === null || matchingThreads.size === 0) return;
    const rows = yield* Effect.forEach(matchingThreads.keys(), projections.findThread, opts);
    const live = rows.flatMap((t) => (t !== null && t.deletedAt === null ? [t] : []));
    const sharing = live.filter(
      (thread) =>
        thread.worktreePath === matchingThreads.get(thread.id) && thread.branch !== input.refName,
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
    for (const thread of sharing) {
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
  const reconcile = Effect.fn("WorktreeBranchSync.reconcile")(function* (input: {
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
    yield* reconcileThreads(input, matchingThreads);
  });
  // Threads whose checkout moved while the server was down get no branch-change event.
  const backfill = Effect.fn("WorktreeBranchSync.backfill")(function* () {
    const paths = yield* projections.getThreadWorktreePaths({ includeArchived: true });
    const canonical = new Map<string, string | null>();
    yield* Effect.forEach(
      new Set(paths.map((thread) => thread.worktreePath)),
      Effect.fnUntraced(function* (worktreePath) {
        canonical.set(
          worktreePath,
          yield* fs.realPath(worktreePath).pipe(Effect.orElseSucceed(() => null)),
        );
      }),
      opts,
    );
    const groups = new Map<string, Map<ThreadId, string>>();
    for (const thread of paths) {
      const cwd = canonical.get(thread.worktreePath);
      if (cwd == null) continue;
      const group = groups.get(cwd) ?? new Map<ThreadId, string>();
      group.set(thread.threadId, thread.worktreePath);
      groups.set(cwd, group);
    }
    for (const [cwd, group] of groups) {
      yield* currentBranch(cwd).pipe(
        Effect.flatMap((refName) => reconcileThreads({ cwd, refName }, group)),
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to reconcile worktree branch", { cwd, cause }),
        ),
      );
    }
  });
  return { reconcile, backfill };
});

export const makeReconcile = Effect.flatMap(GitWorkflowService.GitWorkflowService, (git) =>
  makeWith((cwd) => git.currentBranch(cwd)).pipe(Effect.map(({ reconcile }) => reconcile)),
);

export const backfillWith = (currentBranch: WorktreeBranchSyncDependencies["currentBranch"]) =>
  Effect.flatMap(makeWith(currentBranch), ({ backfill }) => backfill());

export const layerWith = (dependencies: WorktreeBranchSyncDependencies) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const { reconcile } = yield* makeWith(dependencies.currentBranch);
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
    const currentBranch: WorktreeBranchSyncDependencies["currentBranch"] = (cwd) =>
      git.currentBranch(cwd);
    return Layer.merge(
      layerWith({ currentBranch, branchChanges: broadcaster.streamBranchChanges }),
      Layer.effectDiscard(
        forkParked(
          backfillWith(currentBranch).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to backfill worktree branches", { cause }),
            ),
          ),
        ),
      ),
    );
  }),
);
