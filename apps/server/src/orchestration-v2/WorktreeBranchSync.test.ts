import { assert, it } from "@effect/vitest";
import { ThreadId, type OrchestrationV2ServerCommand } from "@t3tools/contracts";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as WorktreeBranchSync from "./WorktreeBranchSync.ts";
import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

function makeGitWorkflowLayer(branch: string) {
  const unused = () => Effect.die("Unused GitWorkflowService call in WorktreeBranchSync.test.ts");
  return Layer.succeed(
    GitWorkflowService.GitWorkflowService,
    GitWorkflowService.GitWorkflowService.of({
      repositoryRoot: unused,
      hasCommit: unused,
      hasRefNamed: unused,
      status: unused,
      localStatus: unused,
      currentBranch: () => Effect.succeed(branch),
      upstreamDivergence: unused,
      remoteStatus: unused,
      invalidateLocalStatus: () => Effect.void,
      invalidateRemoteStatus: () => Effect.void,
      readStatusRefreshRefs: unused,
      readStatusPoll: unused,
      readRefSnapshot: unused,
      invalidateStatus: () => Effect.void,
      headPath: () => Effect.succeed(null),
      pullCurrentBranch: unused,
      autoPullDefaultBranch: unused,
      runStackedAction: unused,
      resolvePullRequest: unused,
      preparePullRequestThread: unused,
      listRefs: unused,
      createWorktree: unused,
      updateWorktreeSubmodules: unused,
      listLocalBranchNames: unused,
      fetchRemote: unused,
      remoteExists: unused,
      remoteBranchExists: unused,
      resolvePrimaryRemoteName: unused,
      resolvePublishedBranchRef: unused,
      resolveRemoteTrackingCommit: unused,
      resolveWorktreeBaseRemote: unused,
      fetchWorktreeBaseCommit: unused,
      resolveDefaultBranchName: unused,
      removeWorktree: unused,
      pruneWorktrees: unused,
      deleteLocalBranch: unused,
      createRef: unused,
      switchRef: unused,
      renameBranch: unused,
      prepareTaskBranch: unused,
      resolveCommit: unused,
    }),
  );
}

function makeVcsBroadcasterLayer(
  branchChanges: Stream.Stream<{ readonly cwd: string; readonly refName: string | null }>,
) {
  const unused = () => Effect.die("Unused VcsStatusBroadcaster call in WorktreeBranchSync.test.ts");
  return Layer.succeed(
    VcsStatusBroadcaster.VcsStatusBroadcaster,
    VcsStatusBroadcaster.VcsStatusBroadcaster.of({
      streamBranchStatus: () => Stream.empty,
      refreshBranchStatus: unused,
      streamBranchChanges: branchChanges,
      getStatus: unused,
      refreshLocalStatus: unused,
      refreshAfterCheckout: () => Effect.void,
      refreshStatus: unused,
      refreshPullRequestStatus: unused,
      streamStatus: () => Stream.empty,
    }),
  );
}

it.effect(
  "reconciles shared worktree branches without changing root checkouts or detached HEADs",
  () =>
    Effect.gen(function* () {
      const reconciled = yield* Deferred.make<void>();
      const quiescence = Quiescence.makeController();
      const commands: OrchestrationV2ServerCommand[] = [];
      const now = yield* DateTime.now;

      const databaseLayer = SqlitePersistence.layerMemory;
      const baseRuntime = ProviderReplayHarness.layerWithRegistry(
        { name: "worktree-branch-sync" },
        ProviderAdapterRegistry.layerFromAdapters([]),
        { databaseLayer, runEffectWorker: false },
      );
      const decoratedThreads = Layer.effect(
        ThreadManagement.ThreadManagementService,
        Effect.gen(function* () {
          const threads = yield* ThreadManagement.ThreadManagementService;
          return ThreadManagement.ThreadManagementService.of({
            ...threads,
            dispatch: (command) =>
              Effect.gen(function* () {
                commands.push(command);
                if (
                  command.type === "thread.metadata.update" &&
                  command.threadId === ThreadId.make("generated")
                ) {
                  return yield* new Orchestrator.OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: "Thread moved before branch metadata could be applied.",
                  });
                }
                return { sequence: commands.length, storedEvents: [] };
              }),
          });
        }),
      ).pipe(Layer.provide(baseRuntime));

      const layer = Layer.mergeAll(
        baseRuntime,
        decoratedThreads,
        Layer.succeed(Quiescence.Quiescence, quiescence.tracker),
        FileSystem.layerNoop({
          realPath: (path) => Effect.succeed(path === "/link/worktree" ? "/worktree" : path),
        }),
        makeVcsBroadcasterLayer(
          Stream.fromIterable([null, "t3/bfc349ae", "union"]).pipe(
            Stream.map((refName) => ({ cwd: "/worktree", refName })),
            Stream.ensuring(Deferred.succeed(reconciled, undefined)),
          ),
        ),
        makeGitWorkflowLayer("union"),
      );

      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const seeded = [
          makeThread(ThreadId.make("generated"), now, {
            branch: "t3/unify-converter-branches",
            worktreePath: "/worktree",
          }),
          makeThread(ThreadId.make("shared"), now, {
            branch: "t3/bfc349ae",
            worktreePath: "/link/worktree",
          }),
          makeThread(ThreadId.make("current"), now, {
            branch: "union",
            worktreePath: "/worktree",
          }),
          makeThread(ThreadId.make("root"), now, {
            branch: "main",
            worktreePath: null,
          }),
          makeThread(ThreadId.make("other"), now, {
            branch: "feature",
            worktreePath: "/other",
          }),
          makeThread(ThreadId.make("archived"), now, {
            branch: "t3/bfc349ae",
            worktreePath: "/worktree",
            archivedAt: now,
          }),
        ];
        yield* sink.write({
          events: seeded.map((thread) => threadCreatedEvent(`seed:${thread.id}`, thread, now)),
        });

        yield* Layer.build(WorktreeBranchSync.layer);
        yield* Deferred.await(reconciled);
        yield* quiescence.awaitIdle;
        assert.deepEqual(
          commands.map((command) => {
            assert.equal(command.type, "thread.metadata.update");
            if (command.type !== "thread.metadata.update") throw new Error("Unexpected command");
            return [
              command.threadId,
              command.branch,
              command.expectedBranch,
              command.expectedWorktreePath,
            ];
          }),
          [
            ["generated", "union", "t3/unify-converter-branches", "/worktree"],
            ["shared", "union", "t3/bfc349ae", "/link/worktree"],
            ["archived", "union", "t3/bfc349ae", "/worktree"],
          ],
        );
      }).pipe(Effect.provide(layer));
    }),
);
