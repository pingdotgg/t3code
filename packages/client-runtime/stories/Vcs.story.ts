import { ProjectId, ThreadId, WS_METHODS } from "@t3tools/contracts";
import { describe, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { Vcs } = Story;

describe("Spec: VCS Subscriptions, Cached Refs, and Stacked Actions", () => {
  it.effect(
    "shares branch subscriptions and switches streams when vcsBranchStatus flips across reconnects",
    () => {
      const box = Vcs.box("vcs-branch-capability-flips", {
        capabilities: { repositoryIdentity: true, vcsBranchStatus: true },
      });

      return Story.make({ name: "vcs-branch-capability-flips", hosts: [box] })(
        Vcs.open(box, { branchStream: { initialRef: "main" } }),
        Vcs.subscribeBranch(box, { as: "first", cwd: "/repo" }),
        Vcs.subscribeBranch(box, { as: "second", cwd: "/repo" }),
        Vcs.expectBranchPull(box, "first", [{ refName: "main", isRepo: true }]),
        Vcs.expectBranchPull(box, "second", [{ refName: "main", isRepo: true }]),
        Vcs.expectBranchMethods(box, [WS_METHODS.subscribeVcsBranch]),

        // Drop vcsBranchStatus capability across reconnect -> falls back to subscribeVcsStatus.
        Vcs.setBranchRef(box, "fallback"),
        Vcs.setCapabilities(box, { repositoryIdentity: true, connectionProbe: true }),
        Vcs.reconnect(box, { minGeneration: 2, backoffWait: "2 seconds" }),
        Vcs.expectBranchReleased(box, "main"),
        Vcs.expectBranchPull(box, "first", [{ refName: "fallback", isRepo: true }]),
        Vcs.expectBranchPull(box, "second", [{ refName: "fallback", isRepo: true }]),
        Vcs.expectBranchMethods(box, [
          WS_METHODS.subscribeVcsBranch,
          WS_METHODS.subscribeVcsStatus,
        ]),

        // Second immediate disconnect runs before the 30s stability window resets exponential backoff.
        Vcs.setBranchRef(box, "restored"),
        Vcs.setCapabilities(box, {
          repositoryIdentity: true,
          connectionProbe: true,
          vcsBranchStatus: true,
        }),
        Vcs.reconnect(box, { minGeneration: 3, backoffWait: "5 seconds" }),
        Vcs.expectBranchReleased(box, "fallback"),
        Vcs.expectBranchPull(box, "first", [{ refName: "restored", isRepo: true }]),
        Vcs.expectBranchPull(box, "second", [{ refName: "restored", isRepo: true }]),
        Vcs.expectBranchMethods(box, [
          WS_METHODS.subscribeVcsBranch,
          WS_METHODS.subscribeVcsStatus,
          WS_METHODS.subscribeVcsBranch,
        ]),

        Vcs.disposeRegistry(box),
        Vcs.expectBranchReleased(box, "restored"),
      );
    },
  );

  it.effect(
    "shares one status stream across modes, defaults omitWorkingTreeFiles, and invalidates refs on refsRevision",
    () => {
      const box = Vcs.box("vcs-status-modes-and-refs-revision");
      const localSlim = { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true };
      const fullSlim = { cwd: "/repo", omitWorkingTreeFiles: true };
      const fullFiles = { cwd: "/repo", omitWorkingTreeFiles: false };
      const expectedHistory = [localSlim, fullSlim, fullFiles, fullSlim, localSlim, fullSlim];

      return Story.make({
        name: "vcs-status-modes-and-refs-revision",
        hosts: [box],
        seedStorage: (storage) => {
          Vcs.seedRefsCache(storage, box, "/repo");
        },
      })(
        Vcs.open(box, { registry: "microtask", statusStream: true }),
        Vcs.expectSameStatusAtom(
          box,
          { cwd: "/repo" },
          { cwd: "/repo", includeRemote: true, omitWorkingTreeFiles: true },
        ),

        // Local-only subscriber opens with includeRemote: false and default omitWorkingTreeFiles: true.
        Vcs.mountStatus(box, "local", { cwd: "/repo", includeRemote: false }),
        Vcs.pushStatus(box, "local", Vcs.snapshot("feature/row", null)),
        Vcs.expectStatus(
          box,
          "local",
          { refName: "feature/row", aheadCount: 0, workingTree: { filesOmitted: true } },
          { awaitRefName: "feature/row" },
        ),
        Vcs.expectStatusStream(box, { subscriptions: [localSlim], liveStreams: 1 }),

        // Mounting full inherits cached success immediately, upgrades stream, and fans out to local.
        Vcs.mountStatus(box, "full", { cwd: "/repo" }, { expectImmediateSuccess: true }),
        Vcs.pushStatus(
          box,
          "full",
          Vcs.snapshot("feature/full", { aheadCount: 3, behindCount: 0 }),
        ),
        Vcs.expectStatus(
          box,
          "full",
          { refName: "feature/full", aheadCount: 3, workingTree: { filesOmitted: true } },
          { awaitRefName: "feature/full" },
        ),
        Vcs.expectStatus(
          box,
          "local",
          { refName: "feature/full", aheadCount: 3 },
          { awaitRefName: "feature/full" },
        ),
        Vcs.expectRefsInvalidation(box, { revision: 0, clears: 0 }),

        // Distinct remote refsRevision values invalidate the refs cache exactly once per revision.
        Vcs.pushStatus(
          box,
          "full",
          Vcs.remoteUpdated({ aheadCount: 3, behindCount: 1, refsRevision: 1 }),
        ),
        Vcs.expectStatus(box, "full", { behindCount: 1 }, { awaitBehindCount: 1 }),
        Vcs.expectRefsInvalidation(box, { revision: 1, clears: 1, cacheSize: 0 }),

        Vcs.pushStatus(
          box,
          "full",
          Vcs.remoteUpdated({ aheadCount: 3, behindCount: 2, refsRevision: 1 }),
        ),
        Vcs.expectStatus(box, "full", { behindCount: 2 }, { awaitBehindCount: 2 }),
        Vcs.expectRefsInvalidation(box, { revision: 1, clears: 1 }),

        Vcs.pushStatus(
          box,
          "full",
          Vcs.remoteUpdated({ aheadCount: 3, behindCount: 3, refsRevision: 2 }),
        ),
        Vcs.expectStatus(box, "full", { behindCount: 3 }, { awaitBehindCount: 3 }),
        Vcs.expectRefsInvalidation(box, { revision: 2, clears: 2 }),
        Vcs.expectStatusStream(box, {
          subscriptions: [localSlim, fullSlim],
          liveStreams: 1,
          maxLiveStreams: 1,
        }),

        // Mounting fullFiles upgrades the shared stream to include working tree files.
        Vcs.mountStatus(box, "fullFiles", { cwd: "/repo", omitWorkingTreeFiles: false }),
        Vcs.pushStatus(
          box,
          "fullFiles",
          Vcs.snapshot(
            "feature/files",
            { aheadCount: 3, behindCount: 3, refsRevision: 2 },
            { omitFiles: false },
          ),
        ),
        Vcs.expectStatus(
          box,
          "fullFiles",
          {
            refName: "feature/files",
            workingTree: { files: [{ path: "a.ts", insertions: 2, deletions: 1 }] },
          },
          {
            awaitPredicate: (v) =>
              v.refName === "feature/files" && v.workingTree.filesOmitted !== true,
          },
        ),
        Vcs.expectStatusStream(box, {
          subscriptions: [localSlim, fullSlim, fullFiles],
          liveStreams: 1,
          maxLiveStreams: 1,
        }),

        // Unmounting fullFiles downgrades back to fullSlim.
        Vcs.unmountStatus(box, "fullFiles"),
        Vcs.pushStatus(
          box,
          "full",
          Vcs.snapshot("feature/full-after-commit", {
            aheadCount: 3,
            behindCount: 3,
            refsRevision: 2,
          }),
        ),
        Vcs.expectStatus(
          box,
          "full",
          { refName: "feature/full-after-commit", aheadCount: 3 },
          { awaitRefName: "feature/full-after-commit" },
        ),

        // Unmounting full downgrades back to localSlim while preserving local's cached success.
        Vcs.unmountStatus(box, "full"),
        Vcs.expectStatusImmediateSuccess(box, "local"),
        Vcs.pushStatus(box, "local", Vcs.snapshot("feature/local-only", null)),
        Vcs.expectStatus(
          box,
          "local",
          { refName: "feature/local-only", aheadCount: 0 },
          { awaitRefName: "feature/local-only" },
        ),

        // Remounting full upgrades again; unmounting all subscribers together avoids extra churn.
        Vcs.mountStatus(box, "full", { cwd: "/repo" }),
        Vcs.pushStatus(
          box,
          "full",
          Vcs.snapshot("feature/full-again", { aheadCount: 1, behindCount: 0, refsRevision: 2 }),
        ),
        Vcs.expectStatus(
          box,
          "full",
          { refName: "feature/full-again", aheadCount: 1 },
          { awaitRefName: "feature/full-again" },
        ),
        Vcs.expectStatusStream(box, { subscriptions: expectedHistory }),

        Vcs.unmountStatus(box, "full", "local"),
        Vcs.expectStatusStream(box, {
          subscriptions: expectedHistory,
          liveStreams: 1,
          maxLiveStreams: 1,
        }),
      );
    },
  );

  it.effect(
    "emits cached refs first, refreshes on invalidation/reconnect, and invalidates across VCS commands",
    () => {
      const box = Vcs.box("vcs-refs-cache-restart-and-commands");

      return Story.make({
        name: "vcs-refs-cache-restart-and-commands",
        hosts: [box],
        seedStorage: (storage) => {
          Vcs.seedRefsCache(storage, box, "/repo");
        },
      })(
        Vcs.open(box, {
          refsServer: {
            gateLive: true,
            restartCwd: "/restart-repo",
            initialDigest: "refs-a",
            pullFails: true,
          },
        }),

        // 1. Cached refs emit immediately while live fetch is gated; live response updates disk cache.
        Vcs.followCachedRefs(box, { as: "repo-refs", cwd: "/repo" }),
        Vcs.expectCachedRefsPull(box, "repo-refs", [Vcs.CACHED_REFS]),
        Vcs.expectListRefsRequest(box, { cwd: "/repo", limit: 100 }),
        Vcs.releaseLiveRefs(box),
        Vcs.expectCachedRefsPull(box, "repo-refs", [Vcs.LIVE_REFS]),
        Vcs.expectRefsCacheEntry(box, "/repo", Vcs.LIVE_REFS),

        // 2. Invalidation adds refresh:true for unfiltered loads until serverRefsRevision commits.
        Vcs.mountListRefs(box, "repo", { cwd: "/repo", limit: 100 }),
        Vcs.expectListRefsRequest(box, { cwd: "/repo", limit: 100 }),
        Vcs.awaitListRefsSuccess(box, "repo"),

        Vcs.invalidateRefs(box),
        Vcs.expectListRefsRequest(box, { cwd: "/repo", limit: 100, refresh: true }),

        Vcs.mountListRefs(box, "other-repo", { cwd: "/other-repo", limit: 100 }),
        Vcs.expectListRefsRequest(box, { cwd: "/other-repo", limit: 100, refresh: true }),
        // Wait for the unfiltered refresh to commit serverRefsRevision before mounting a filtered query.
        Vcs.awaitListRefsSuccess(box, "other-repo"),

        Vcs.mountListRefs(box, "other-repo-filtered", {
          cwd: "/other-repo",
          query: "release",
          limit: 100,
        }),
        Vcs.expectListRefsRequest(box, { cwd: "/other-repo", query: "release", limit: 100 }),
        Vcs.disposeRegistry(box),

        // 3. Disconnect interrupts an in-flight refs fetch and retries it cleanly after reconnect.
        Vcs.startCachedRefsHead(box, { as: "restart-head", cwd: "/restart-repo" }),
        Vcs.awaitRestartFetchStarted(box),
        Vcs.dropSockets(box),
        Vcs.awaitRestartFetchInterrupted(box, { expectedInterruptions: 1 }),
        Vcs.awaitReconnectAfterDrop(box, { minGeneration: 2 }),
        Vcs.expectCachedRefsHead(box, "restart-head", Vcs.LIVE_REFS, { expectedCalls: 2 }),

        // 4. Commands invalidate refs on failure, digest change, PR preparation, and worktree pull.
        Vcs.freshRegistry(box),
        Vcs.writeRefsCache(box, "/repo", Vcs.CACHED_REFS),
        Vcs.runPull(box, "/repo", { expect: "failure" }),
        Vcs.expectRefsInvalidation(box, { revision: 1, clears: 1, cacheSize: 0 }),

        Vcs.runRefreshStatus(box, { cwd: "/repo" }, { expect: "success" }),
        Vcs.expectRefsInvalidation(box, { revision: 2, clears: 2 }),
        Vcs.runRefreshStatus(box, { cwd: "/repo" }),
        Vcs.runRefreshStatus(box, { cwd: "/repo", omitResult: true }),
        Vcs.expectRefsInvalidation(box, { revision: 2, clears: 2 }),

        Vcs.setRefsDigest(box, "refs-b"),
        Vcs.runRefreshStatus(box, { cwd: "/repo", omitResult: true }),
        Vcs.expectRefsInvalidation(box, { revision: 3, clears: 3 }),

        Vcs.runRefreshPicker(box, "/repo"),
        Vcs.expectRefsInvalidation(box, { revision: 3, clears: 3 }),

        Vcs.setPickerRefreshFails(box, true),
        Vcs.runRefreshPicker(box, "/repo", { expect: "failure" }),
        Vcs.setPickerRefreshFails(box, false),
        Vcs.expectRefsInvalidation(box, { revision: 3, clears: 3 }),

        Vcs.setRefsDigest(box, "refs-c"),
        Vcs.runRefreshPicker(box, "/repo"),
        Vcs.expectRefsInvalidation(box, { revision: 4, clears: 4 }),
        Vcs.expectRefreshInputs(box, [
          { cwd: "/repo" },
          { cwd: "/repo" },
          { cwd: "/repo", omitResult: true },
          { cwd: "/repo", omitResult: true },
          { cwd: "/repo", localOnly: true, omitResult: true },
          { cwd: "/repo", localOnly: true, omitResult: true },
          { cwd: "/repo", localOnly: true, omitResult: true },
        ]),

        Vcs.runPreparePullRequestThread(
          box,
          { cwd: "/repo", reference: "42", mode: "local" },
          { expect: "success" },
        ),
        Vcs.expectRefsInvalidation(box, { revision: 5, clears: 5 }),

        Vcs.runRefreshStatus(box, { cwd: "/repo" }),
        Vcs.expectRefsInvalidation(box, { revision: 6, clears: 6 }),
        Vcs.runRefreshStatus(box, { cwd: "/repo" }),
        Vcs.expectRefsInvalidation(box, { revision: 6, clears: 6 }),

        Vcs.runPull(box, "/repo-worktree", { expect: "any" }),
        Vcs.runRefreshStatus(box, { cwd: "/repo" }),
        Vcs.expectRefsInvalidation(box, { revision: 8, clears: 8 }),
      );
    },
  );

  it.effect(
    "streams runStackedAction over WS and invalidates refs on success, failure, and interruption",
    () => {
      const box = Vcs.box("vcs-stacked-action-ref-invalidation");
      const cwd = "/repo";
      const action = "commit_push" as const;
      const threadId = ThreadId.make("thread-stacked-action");
      const projectId = ProjectId.make("project-stacked-action");

      return Story.make({ name: "vcs-stacked-action-ref-invalidation", hosts: [box] })(
        Vcs.open(box, {
          stackedActions: {
            cwd,
            action,
            outcomes: {
              "invalidate-success": "success",
              "invalidate-interrupted": "interrupt",
              "invalidate-failure": {
                failPhase: "push",
                message: "push failed after creating the branch",
              },
            },
          },
        }),
        Vcs.expectRefsInvalidation(box, { revision: 0 }),

        // 1. Success resets action state, invalidates refs, and forwards thread/project metadata.
        Vcs.writeRefsCache(box, cwd, Vcs.CACHED_REFS),
        Vcs.runStackedAction(box, {
          cwd,
          action,
          actionId: "invalidate-success",
          threadId,
          projectId,
          expectResult: "success",
          expectActionState: "empty",
        }),
        Vcs.expectRefsInvalidation(box, { revision: 1, clears: 1, cacheSize: 0 }),
        Vcs.expectStackedActionInputs(box, [
          {
            actionId: Vcs.transportActionId(box, cwd, "invalidate-success"),
            cwd,
            action,
            threadId,
            projectId,
          },
        ]),

        // 2. Failure records the error in action state and still invalidates refs.
        Vcs.writeRefsCache(box, cwd, Vcs.CACHED_REFS),
        Vcs.runStackedAction(box, {
          cwd,
          action,
          actionId: "invalidate-failure",
          expectResult: "failure",
          expectActionState: {
            isRunning: false,
            operation: "run_change_request",
            actionId: "invalidate-failure",
            error: "Source control action 'commit_push' failed during push.",
          },
        }),
        Vcs.expectRefsInvalidation(box, { revision: 2, clears: 2, cacheSize: 0 }),

        // 3. Interruption yields an interrupt-only failure, clears action state, and invalidates refs.
        Vcs.writeRefsCache(box, cwd, Vcs.CACHED_REFS),
        Vcs.runStackedAction(box, {
          cwd,
          action,
          actionId: "invalidate-interrupted",
          expectResult: "interrupt",
          expectActionState: "empty",
        }),
        Vcs.expectRefsInvalidation(box, { revision: 3, clears: 3, cacheSize: 0 }),
      );
    },
  );
});
