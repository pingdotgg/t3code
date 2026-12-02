import * as NodeV8 from "node:v8";
import * as NodeVM from "node:vm";

import { SourceControlProviderKind } from "@t3tools/contracts";
import { assert, it, describe } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ByteSize from "effect/ByteSize";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as Scope from "effect/Scope";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import type {
  BackgroundScope,
  VcsBranchStatus,
  VcsStatusLocalResult,
  VcsStatusRemoteResult,
  VcsStatusResult,
  VcsStatusStreamEvent,
} from "@t3tools/contracts";
import { GitCommandError, GitManagerError } from "@t3tools/contracts";
import { applyGitStatusStreamEvent } from "@t3tools/shared/git";

import * as VcsAutomaticFetchInterval from "./VcsAutomaticFetchInterval.ts";
import * as VcsStatusBroadcaster from "./VcsStatusBroadcaster.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";
import * as VcsProcess from "./VcsProcess.ts";
import * as ServerConfig from "../config.ts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

const TEST_EPOCH = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");

const baseLocalStatus: VcsStatusLocalResult = {
  isRepo: true,
  sourceControlProvider: {
    kind: SourceControlProviderKind.make("github"),
    name: "GitHub",
    baseUrl: "https://github.com",
  },
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: "feature/status-broadcast",
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
};

const baseRemoteStatus: VcsStatusRemoteResult = {
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
};

const remoteStatusWithPr: VcsStatusRemoteResult = {
  ...baseRemoteStatus,
  pr: {
    number: 2978,
    title: "[codex] Rewrite client connection architecture",
    url: "https://github.com/pingdotgg/t3code/pull/2978",
    baseRef: "main",
    headRef: "upstream-topic",
    state: "open",
  },
};

function layerTestFor(state: {
  currentLocalStatus: VcsStatusLocalResult;
  currentRemoteStatus: VcsStatusRemoteResult | null;
  currentDivergence?: Pick<VcsStatusRemoteResult, "aheadCount" | "behindCount">;
  localStatusCalls: number;
  remoteStatusCalls: number;
  localInvalidationCalls: number;
  remoteInvalidationCalls: number;
  remoteStatusRefreshUpstreamValues?: Array<boolean | undefined>;
  remoteStatusReusedDetails?: Array<boolean>;
  localStatusBranchChanges?: Array<boolean>;
  refSnapshot?: string | null;
  worktreeStamp?: string | null;
  recheckPollStamp?: Effect.Effect<string | null>;
  refsGeneration?: number;
  digestReads?: Array<string | undefined>;
  remoteStatusError?: GitManagerError;
  backgroundWorkEnabled?: boolean;
  automaticFetchInterval?: Effect.Effect<Duration.Duration>;
  beforeRemoteStatus?: Effect.Effect<void, GitManagerError>;
  beforeLocalStatus?: Effect.Effect<void>;
  beforeCurrentBranch?: Effect.Effect<void>;
  beforeInvalidate?: Effect.Effect<void>;
  branchRead?: () => Effect.Effect<string | null, GitCommandError>;
  fileSystem?: FileSystem.FileSystem;
  autoPullDefaultBranch?: GitWorkflowService.GitWorkflowService["Service"]["autoPullDefaultBranch"];
  headPath?: string;
  headPathCalls?: number;
  beforeHeadPath?: Effect.Effect<void>;
  failLocalStatus?: boolean;
  onLocalStatusFailure?: Effect.Effect<void>;
}) {
  return VcsStatusBroadcaster.layer.pipe(
    Layer.provideMerge(
      state.fileSystem
        ? Layer.merge(Layer.succeed(FileSystem.FileSystem, state.fileSystem), Path.layer)
        : NodeServices.layer,
    ),
    Layer.provide(layerBackgroundPolicy(() => state.backgroundWorkEnabled !== false)),
    Layer.provide(
      Layer.succeed(
        VcsAutomaticFetchInterval.VcsAutomaticFetchInterval,
        state.automaticFetchInterval ?? Effect.succeed(Duration.seconds(30)),
      ),
    ),
    Layer.provide(
      Layer.mock(GitWorkflowService.GitWorkflowService)({
        localStatus: (_input, options) =>
          Effect.suspend(() => {
            state.localStatusCalls += 1;
            const includeBranchChanges = options?.includeBranchChanges !== false;
            state.localStatusBranchChanges?.push(includeBranchChanges);
            const { branchChanges: _branchChanges, ...withoutBranchChanges } =
              state.currentLocalStatus;
            if (state.failLocalStatus) {
              return (state.onLocalStatusFailure ?? Effect.void).pipe(
                Effect.andThen(
                  Effect.fail(
                    new GitManagerError({
                      operation: "VcsStatusBroadcaster.test",
                      cwd: "/repo",
                      detail: "index.lock is held",
                    }),
                  ),
                ),
              );
            }
            return (state.beforeLocalStatus ?? Effect.void).pipe(
              Effect.as(includeBranchChanges ? state.currentLocalStatus : withoutBranchChanges),
            );
          }),
        repositoryRoot: () => Effect.sync(() => (state.currentLocalStatus.isRepo ? "/repo" : null)),
        currentBranch: () =>
          state.branchRead
            ? state.branchRead()
            : (state.beforeCurrentBranch ?? Effect.void).pipe(
                Effect.andThen(Effect.sync(() => state.currentLocalStatus.refName)),
              ),
        readStatusRefreshRefs: () =>
          Effect.sync(() => (state.refSnapshot === undefined ? "refs" : state.refSnapshot)),
        readStatusPoll: (_cwd, branch) =>
          Effect.sync(() =>
            state.refSnapshot === null
              ? null
              : {
                  inputStamp: state.refSnapshot ?? "refs",
                  inputStampAfterLookup:
                    state.recheckPollStamp ?? Effect.succeed(state.refSnapshot ?? "refs"),
                  refsGeneration: state.refsGeneration ?? 1,
                  details: {
                    isRepo: state.currentLocalStatus.isRepo,
                    branch,
                    hasPrimaryRemote: state.currentLocalStatus.hasPrimaryRemote,
                    defaultBranch: null,
                    isDefaultBranch: state.currentLocalStatus.isDefaultRef,
                    upstreamRef: null,
                    hasUpstream: false,
                    aheadCount: 0,
                    behindCount: 0,
                    aheadOfDefaultCount: 0,
                  },
                },
          ),
        readRefSnapshot: (_cwd, refs) =>
          Effect.sync(() => {
            state.digestReads?.push(refs);
            const localRefs =
              refs ?? (state.refSnapshot === undefined ? "refs" : state.refSnapshot);
            return localRefs === null || state.worktreeStamp === null
              ? null
              : `${localRefs}\0${state.worktreeStamp ?? ""}`;
          }),
        upstreamDivergence: () =>
          Effect.sync(() => {
            const refName = state.currentLocalStatus.refName;
            if (!state.currentRemoteStatus?.hasUpstream || refName === null) return null;
            const { aheadCount, behindCount } =
              state.currentDivergence ?? state.currentRemoteStatus;
            return {
              refName,
              aheadCount,
              behindCount,
              details: {
                isRepo: true,
                hasPrimaryRemote: true,
                defaultBranch: "main",
                isDefaultBranch: false,
                branch: refName,
                upstreamRef: `origin/${refName}`,
                hasUpstream: true,
                aheadCount,
                behindCount,
                aheadOfDefaultCount: aheadCount,
              },
            };
          }),
        remoteStatus: (_input, options) =>
          Effect.suspend(() => {
            return (state.beforeRemoteStatus ?? Effect.void).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  state.remoteStatusCalls += 1;
                  state.remoteStatusRefreshUpstreamValues?.push(options?.refreshUpstream);
                  state.remoteStatusReusedDetails?.push(options?.statusDetails !== undefined);
                  return state.currentRemoteStatus;
                }),
              ),
              Effect.tap(() =>
                state.remoteStatusError ? Effect.fail(state.remoteStatusError) : Effect.void,
              ),
            );
          }),
        invalidateLocalStatus: () =>
          Effect.sync(() => {
            state.localInvalidationCalls += 1;
          }).pipe(Effect.andThen(state.beforeInvalidate ?? Effect.void)),
        invalidateRemoteStatus: () =>
          Effect.sync(() => {
            state.remoteInvalidationCalls += 1;
          }),
        invalidateStatus: () =>
          Effect.sync(() => {
            state.localInvalidationCalls += 1;
            state.remoteInvalidationCalls += 1;
          }),
        ...(state.autoPullDefaultBranch
          ? { autoPullDefaultBranch: state.autoPullDefaultBranch }
          : {}),
        headPath: () =>
          (state.beforeHeadPath ?? Effect.void).pipe(
            Effect.andThen(
              Effect.sync(() => {
                state.headPathCalls = (state.headPathCalls ?? 0) + 1;
                return state.headPath ?? null;
              }),
            ),
          ),
      }),
    ),
  );
}

function layerBackgroundPolicy(shouldRunScopeWork: (scope: BackgroundScope) => boolean) {
  return Layer.mock(BackgroundPolicy.BackgroundPolicy)({
    reportClientActivity: () => Effect.void,
    removeRpcClient: () => Effect.void,
    snapshot: Effect.succeed({
      hostPower: {
        source: "unknown",
        idle: "unknown",
        idleSeconds: null,
        locked: "unknown",
        suspended: false,
        onBattery: "unknown",
        lowPowerMode: "unknown",
        thermalState: "unknown",
        stale: true,
        updatedAt: TEST_EPOCH,
      },
      leases: [],
      activeForegroundLeaseCount: 0,
      activeScopeKeys: [],
      shouldRunOpportunisticWork: false,
      updatedAt: TEST_EPOCH,
    }),
    shouldRunScopeWork: (scope) => Effect.sync(() => shouldRunScopeWork(scope)),
    shouldRunOpportunisticWork: Effect.succeed(true),
  });
}

describe("VcsStatusBroadcaster", () => {
  it.effect.each(["passive subscriptions", "status reads", "local refreshes", "full refreshes"])(
    "bounds historical snapshots from %s while retaining recently read entries",
    (source) => {
      const state = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: baseRemoteStatus,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
      };

      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        yield* broadcaster.getStatus({ cwd: "/hot-repo" });
        for (let index = 0; index < 1_000; index += 1) {
          const cwd = `/visited-repo-${index}`;
          if (source === "passive subscriptions") {
            yield* Stream.runHead(broadcaster.streamStatus({ cwd, includeRemote: false }));
          } else if (source === "status reads") {
            yield* broadcaster.getStatus({ cwd });
          } else if (source === "local refreshes") {
            yield* broadcaster.refreshLocalStatus(cwd);
          } else {
            yield* broadcaster.refreshStatus(cwd);
          }
          const localCalls = state.localStatusCalls;
          const remoteCalls = state.remoteStatusCalls;
          yield* broadcaster.getStatus({ cwd: "/hot-repo" });
          assert.equal(state.localStatusCalls, localCalls);
          assert.equal(state.remoteStatusCalls, remoteCalls);
        }

        // These sources cache totals without branch changes, which a status read replaces.
        const reread = source === "passive subscriptions" || source === "local refreshes" ? 1 : 0;
        const localCalls = state.localStatusCalls;
        const invalidations = state.localInvalidationCalls;
        yield* broadcaster.getStatus({ cwd: "/visited-repo-999" });
        assert.equal(state.localStatusCalls, localCalls + reread);
        assert.equal(state.localInvalidationCalls, invalidations + reread);
        yield* broadcaster.getStatus({ cwd: "/visited-repo-0" });
        assert.equal(state.localStatusCalls, localCalls + reread + 1);
        assert.equal(state.localInvalidationCalls, invalidations + reread);
      }).pipe(Effect.provide(layerTestFor(state)));
    },
  );

  it.effect("a subscriber that stops reading does not keep every change it missed", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: null,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      fileSystem: FileSystem.makeNoop({ realPath: (cwd) => Effect.succeed(cwd) }),
    };
    const statusWithInsertions = (insertions: number): VcsStatusLocalResult => ({
      ...baseLocalStatus,
      hasWorkingTreeChanges: true,
      workingTree: { files: [], insertions, deletions: 0 },
    });
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const snapshotSeen = yield* Deferred.make<void>();
      const resumeReading = yield* Deferred.make<void>();
      const updates = yield* Queue.unbounded<VcsStatusStreamEvent>();
      yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.runForEach((event) =>
          event._tag === "snapshot"
            ? Deferred.succeed(snapshotSeen, undefined).pipe(
                Effect.andThen(Deferred.await(resumeReading)),
              )
            : Queue.offer(updates, event),
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(snapshotSeen);

      // Like a client that stopped acknowledging chunks while its repository kept changing.
      const missed = 200;
      for (let insertions = 1; insertions <= missed; insertions++) {
        state.currentLocalStatus = statusWithInsertions(insertions);
        yield* broadcaster.refreshLocalStatus("/repo");
      }
      const latest = missed + 1;
      state.currentLocalStatus = statusWithInsertions(latest);
      yield* broadcaster.refreshLocalStatus("/repo");
      yield* Deferred.succeed(resumeReading, undefined);

      let delivered = 0;
      while (true) {
        const update = yield* Queue.take(updates);
        delivered += 1;
        if (update._tag === "localUpdated" && update.local.workingTree.insertions === latest) {
          break;
        }
      }
      // The reader only needs the newest status; holding every missed change grows without bound.
      assert.isAtMost(delivered, 2);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("a subscriber blocked on its snapshot does not keep the changes it missed", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: null,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      fileSystem: FileSystem.makeNoop({ realPath: (cwd) => Effect.succeed(cwd) }),
    };
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const snapshotSeen = yield* Deferred.make<void>();
      yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.runForEach(() =>
          Deferred.succeed(snapshotSeen, undefined).pipe(Effect.andThen(Effect.never)),
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(snapshotSeen);

      const published: Array<WeakRef<VcsStatusLocalResult["workingTree"]>> = [];
      for (let insertions = 1; insertions <= 200; insertions++) {
        const workingTree = { files: [], insertions, deletions: 0 };
        published.push(new WeakRef(workingTree));
        state.currentLocalStatus = { ...baseLocalStatus, hasWorkingTreeChanges: true, workingTree };
        yield* broadcaster.refreshLocalStatus("/repo");
      }
      yield* eventLoopTurn;
      collectGarbage();

      const retained = published.filter((ref) => ref.deref() !== undefined).length;
      // At most the recent changes kept for a reader that keeps up, plus the cached status.
      assert.isAtMost(retained, 20);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("keeps a watched cwd's snapshot until its last subscriber leaves", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      backgroundWorkEnabled: false,
      automaticFetchInterval: Effect.succeed(Duration.zero),
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const subscription = yield* Scope.make();
      const remoteLoaded = yield* Deferred.make<void>();
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/active-repo" }), (event) =>
        event._tag === "remoteUpdated" ? Deferred.succeed(remoteLoaded, undefined) : Effect.void,
      ).pipe(Effect.forkIn(subscription));
      yield* Deferred.await(remoteLoaded);
      for (let index = 0; index < 1_000; index += 1) {
        yield* broadcaster.getStatus({ cwd: `/visited-repo-${index}` });
      }

      // With fetching disabled, nothing would reload a remote dropped from the cache.
      const localCalls = state.localStatusCalls;
      const remoteCalls = state.remoteStatusCalls;
      const snapshot = yield* Stream.runHead(broadcaster.streamStatus({ cwd: "/active-repo" }));
      assert.deepStrictEqual(Option.getOrThrow(snapshot), {
        _tag: "snapshot",
        local: baseLocalStatus,
        remote: { ...remoteStatusWithPr, refsRevision: 1 },
      });
      assert.equal(state.localStatusCalls, localCalls);
      assert.equal(state.remoteStatusCalls, remoteCalls);
      // Turn completion skips a cwd it has no snapshot for.
      const turnEndRemote = { ...remoteStatusWithPr, aheadCount: 1 };
      state.currentRemoteStatus = turnEndRemote;
      assert.deepStrictEqual(yield* broadcaster.refreshPullRequestStatus("/active-repo"), {
        ...turnEndRemote,
        refsRevision: 1,
      });

      yield* Scope.close(subscription, Exit.void);
      for (let index = 1_000; index < 2_000; index += 1) {
        yield* broadcaster.getStatus({ cwd: `/visited-repo-${index}` });
      }
      const releasedCalls = state.localStatusCalls;
      yield* broadcaster.getStatus({ cwd: "/active-repo" });
      assert.equal(state.localStatusCalls, releasedCalls + 1);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("a reopened subscription reads totals changed while none was open", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      backgroundWorkEnabled: false,
    };
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const open = Stream.runHead(broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }));
      yield* open;
      // An unwatched read refills both caches before the change below.
      yield* broadcaster.refreshLocalStatus("/repo");
      const invalidations = state.localInvalidationCalls;
      state.currentLocalStatus = {
        ...baseLocalStatus,
        hasWorkingTreeChanges: true,
        workingTree: { files: [], insertions: 2, deletions: 0 },
      };
      assert.deepStrictEqual(Option.getOrThrow(yield* open), {
        _tag: "snapshot",
        local: state.currentLocalStatus,
        remote: null,
      });
      assert.equal(state.localInvalidationCalls, invalidations + 1);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("keeps an unwatched refresh coherent while other directories fill the cache", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: { ...remoteStatusWithPr, behindCount: 2 },
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };
    const policyStarted = Deferred.makeUnsafe<void>();
    const releasePolicy = Deferred.makeUnsafe<void>();
    const layer = layerTestFor(state).pipe(
      Layer.provide(
        Layer.succeed(VcsStatusBroadcaster.VcsAutoPullPolicy, {
          isEnabled: () =>
            Deferred.succeed(policyStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releasePolicy)),
              Effect.as(false),
            ),
        }),
      ),
    );
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const refresh = yield* broadcaster.refreshStatus("/refreshing-repo").pipe(Effect.forkScoped);
      yield* Deferred.await(policyStarted);
      for (let index = 0; index < 256; index += 1) {
        yield* broadcaster.refreshLocalStatus(`/other-repo-${index}`);
      }
      yield* Deferred.succeed(releasePolicy, undefined);
      const { refsDigest: _refsDigest, ...result } = yield* Fiber.join(refresh);
      assert.deepStrictEqual(result, { ...baseLocalStatus, ...state.currentRemoteStatus });
    }).pipe(Effect.provide(layer), Effect.scoped);
  });

  it.effect("trims excess snapshots when the last watched directories are released", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      backgroundWorkEnabled: false,
    };
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const scopes = [];
      for (let index = 0; index < 257; index += 1) {
        const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );
        scopes.push(scope);
        const ready = yield* Deferred.make<void>();
        yield* Stream.runForEach(
          broadcaster.streamStatus({ cwd: `/watched-repo-${index}`, includeRemote: false }),
          () => Deferred.succeed(ready, undefined),
        ).pipe(Effect.forkIn(scope));
        yield* Deferred.await(ready);
      }
      for (const scope of scopes) yield* Scope.close(scope, Exit.void);
      const reads = state.localStatusCalls;
      // A cache read protects its own cwd before trimming; only teardown can evict this oldest cwd.
      yield* Stream.runHead(
        broadcaster.streamStatus({ cwd: "/watched-repo-0", includeRemote: false }),
      );
      assert.equal(state.localStatusCalls, reads + 1);
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  });

  it.effect("refreshes queued behind a running one share the next git status read", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      fileSystem: FileSystem.makeNoop({ realPath: (cwd) => Effect.succeed(cwd) }),
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      state.beforeLocalStatus = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const running = yield* broadcaster
        .refreshLocalStatus("/repo")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(started);
      // Requested while the first read runs, so that read may predate their change.
      state.currentLocalStatus = { ...baseLocalStatus, hasWorkingTreeChanges: true };
      const queued = yield* Effect.all(
        [broadcaster.refreshLocalStatus("/repo"), broadcaster.refreshLocalStatus("/repo")],
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);

      assert.isFalse((yield* Fiber.join(running)).hasWorkingTreeChanges);
      const [second, third] = yield* Fiber.join(queued);
      assert.isTrue(second.hasWorkingTreeChanges);
      assert.isTrue(third.hasWorkingTreeChanges);
      assert.strictEqual(state.localStatusCalls, 2);

      yield* broadcaster.refreshLocalStatus("/repo");
      assert.strictEqual(state.localStatusCalls, 3);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect(
    "streams fresh branch-only reads, detached HEAD, non-repositories, and detailed demand without mixing results",
    () => {
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        fileSystem: FileSystem.makeNoop({
          realPath: (cwd) => Effect.succeed(cwd === "/alias" ? "/repo" : cwd),
        }),
      };
      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const branches = yield* Stream.toPull(broadcaster.streamBranchStatus({ cwd: "/repo" }));
        assert.deepEqual(yield* branches, [{ refName: baseLocalStatus.refName, isRepo: true }]);
        assert.equal(state.localStatusCalls, 0);
        state.currentLocalStatus = { ...baseLocalStatus, refName: "external" };
        yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
        assert.deepEqual(yield* branches, [{ refName: "external", isRepo: true }]);
        state.currentLocalStatus = { ...baseLocalStatus, refName: null };
        yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
        assert.deepEqual(yield* branches, [{ refName: null, isRepo: true }]);
        state.currentLocalStatus = { ...baseLocalStatus, isRepo: false, refName: null };
        yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
        assert.deepEqual(yield* branches, [{ refName: null, isRepo: false }]);
        assert.equal(state.localStatusCalls, 0);
        const detailScope = yield* Scope.make();
        const details = yield* Stream.toPull(
          broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
        ).pipe(Scope.provide(detailScope));
        assert.deepEqual(yield* details, [
          { _tag: "snapshot", local: state.currentLocalStatus, remote: null },
        ]);
        const callsWithDetail = state.localStatusCalls;
        const extraBranches = yield* Stream.toPull(
          broadcaster.streamBranchStatus({ cwd: "/repo" }),
        );
        yield* extraBranches;
        yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
        assert.equal(state.localStatusCalls, callsWithDetail);
        state.currentLocalStatus = {
          ...baseLocalStatus,
          refName: "changed",
          workingTree: { files: [], insertions: 12, deletions: 3 },
        };
        yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
        assert.deepEqual(yield* details, [
          { _tag: "localUpdated", local: state.currentLocalStatus },
        ]);
        assert.deepEqual(yield* branches, [{ refName: "changed", isRepo: true }]);
        const secondScope = yield* Scope.make();
        const secondDetails = yield* Stream.toPull(
          broadcaster.streamStatus({ cwd: "/alias", includeRemote: false }),
        ).pipe(Scope.provide(secondScope));
        yield* secondDetails;
        yield* Scope.close(detailScope, Exit.void);
        state.currentLocalStatus = {
          ...state.currentLocalStatus,
          workingTree: { files: [], insertions: 20, deletions: 4 },
        };
        yield* broadcaster.refreshLocalStatus("/repo");
        assert.deepEqual(yield* secondDetails, [
          { _tag: "localUpdated", local: state.currentLocalStatus },
        ]);
        yield* Scope.close(secondScope, Exit.void);
        const callsAfterRelease = state.localStatusCalls;
        state.currentLocalStatus = {
          ...state.currentLocalStatus,
          workingTree: { files: [], insertions: 30, deletions: 5 },
        };
        yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
        assert.equal(state.localStatusCalls, callsAfterRelease);
        const reopened = yield* Stream.toPull(
          broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
        );
        assert.deepEqual(yield* reopened, [
          { _tag: "snapshot", local: state.currentLocalStatus, remote: null },
        ]);
        state.currentLocalStatus = {
          ...baseLocalStatus,
          isRepo: false,
          refName: null,
        };
        yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
        assert.deepEqual(yield* reopened, [
          { _tag: "localUpdated", local: state.currentLocalStatus },
        ]);
        assert.deepEqual(yield* branches, [{ refName: null, isRepo: false }]);
        assert.equal(state.remoteStatusCalls, 0);
      }).pipe(Effect.provide(layerTestFor(state)));
    },
  );

  it.effect("publishes the new branch before pending detailed status completes", () => {
    const state = newState();
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const branches = yield* Stream.toPull(broadcaster.streamBranchStatus({ cwd: "/repo" }));
      yield* branches;
      const reading = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      state.beforeLocalStatus = Deferred.succeed(reading, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
      );
      const details = yield* Stream.runHead(
        broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(reading);
      state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/next" };
      const update = yield* branches.pipe(Effect.forkScoped({ startImmediately: true }));
      yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
      // The detailed read is still held, so the branch arrives without waiting for it.
      assert.deepEqual(yield* Fiber.join(update), [{ refName: "feature/next", isRepo: true }]);
      state.beforeLocalStatus = Effect.void;
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(details);
      yield* broadcaster.getStatus({ cwd: "/repo" });
      state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/latest" };
      yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
      assert.deepEqual(yield* branches, [{ refName: "feature/latest", isRepo: true }]);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("invalidates totals for a refresh arriving after detailed demand closes", () => {
    const state = newState();
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const detailScope = yield* Scope.make();
      const details = yield* Stream.toPull(
        broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
      ).pipe(Scope.provide(detailScope));
      yield* details;
      const reading = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      state.currentLocalStatus = {
        ...baseLocalStatus,
        refName: "feature/next",
        workingTree: { files: [], insertions: 1, deletions: 0 },
      };
      state.beforeLocalStatus = Deferred.succeed(reading, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
      );
      yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
      yield* Deferred.await(reading);
      yield* Scope.close(detailScope, Exit.void);
      state.currentLocalStatus = {
        ...state.currentLocalStatus,
        workingTree: { files: [], insertions: 2, deletions: 0 },
      };
      const trailing = yield* broadcaster
        .refreshBranchStatus({ cwd: "/repo" })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      state.beforeLocalStatus = Effect.void;
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(trailing);
      const reopened = yield* Stream.runHead(
        broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
      );
      assert.deepEqual(
        reopened,
        Option.some({ _tag: "snapshot" as const, local: state.currentLocalStatus, remote: null }),
      );
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("upgrades an in-flight branch refresh when detailed demand arrives", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: null,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const reading = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      state.beforeCurrentBranch = Deferred.succeed(reading, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
      );
      const refresh = yield* broadcaster
        .refreshBranchStatus({ cwd: "/repo" })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(reading);
      const detailsFiber = yield* Stream.runHead(
        broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
      ).pipe(Effect.forkScoped);
      state.currentLocalStatus = {
        ...baseLocalStatus,
        workingTree: { files: [], insertions: 8, deletions: 2 },
      };
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(refresh);
      assert.deepEqual(
        yield* Fiber.join(detailsFiber),
        Option.some({ _tag: "snapshot" as const, local: state.currentLocalStatus, remote: null }),
      );
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("publishes terminal branch switches and validates cached status reads", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const branchEvents = yield* broadcaster.streamBranchChanges.pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      );
      const subscribed = yield* Deferred.make<void>();
      const events = yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.tap((event) =>
          event._tag === "snapshot" ? Deferred.succeed(subscribed, undefined) : Effect.void,
        ),
        Stream.take(3),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);

      state.currentLocalStatus = { ...baseLocalStatus, refName: "main" };
      state.currentRemoteStatus = baseRemoteStatus;
      const invalidations = state.localInvalidationCalls;
      const refreshed = yield* broadcaster.refreshStatus("/repo", { localOnly: true });
      assert.equal(refreshed.refName, "main");
      assert.isNull(refreshed.pr);
      assert.equal(state.localInvalidationCalls, invalidations + 1);
      assert.equal(state.remoteStatusCalls, 1);
      assert.equal(state.remoteInvalidationCalls, 1);
      assert.deepStrictEqual((yield* Fiber.join(events)).slice(1), [
        { _tag: "remoteUpdated", remote: null },
        { _tag: "localUpdated", local: state.currentLocalStatus },
      ]);
      assert.isNull((yield* broadcaster.getStatus({ cwd: "/repo" })).pr);
      assert.equal(state.remoteStatusCalls, 2);
      state.currentLocalStatus = { ...state.currentLocalStatus, hasWorkingTreeChanges: true };
      yield* broadcaster.refreshLocalStatus("/repo");
      state.currentLocalStatus = { ...baseLocalStatus, refName: "union" };
      state.currentRemoteStatus = null;
      const queried = yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.equal(queried.refName, "union");
      assert.isNull(queried.pr);
      const snapshot = yield* broadcaster
        .streamStatus({ cwd: "/repo", includeRemote: false })
        .pipe(Stream.take(1), Stream.runCollect);
      assert.deepStrictEqual(snapshot[0], {
        _tag: "snapshot",
        local: state.currentLocalStatus,
        remote: null,
      });
      assert.deepStrictEqual(yield* Fiber.join(branchEvents), [
        { cwd: "/repo", refName: "main" },
        { cwd: "/repo", refName: "union" },
      ]);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect(
    "preserves cached remote status when a local-only refresh stays on the same branch",
    () => {
      const state = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: { ...remoteStatusWithPr, aheadCount: 2, behindCount: 3 },
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
      };

      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const initial = yield* broadcaster.getStatus({ cwd: "/repo" });
        const { refsDigest, ...refreshed } = yield* broadcaster.refreshStatus("/repo", {
          localOnly: true,
        });
        assert.isString(refsDigest);
        assert.deepStrictEqual(refreshed, initial);
        assert.deepStrictEqual(yield* broadcaster.getStatus({ cwd: "/repo" }), refreshed);
        assert.equal(state.localInvalidationCalls, 1);
        assert.equal(state.remoteInvalidationCalls, 1);
        assert.equal(state.remoteStatusCalls, 1);
      }).pipe(Effect.provide(layerTestFor(state)));
    },
  );

  it.effect("a local-only refresh that overlaps the first remote poll keeps its PR", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const pollStarted = yield* Deferred.make<void>();
      const releasePoll = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.succeed(pollStarted, undefined).pipe(
        Effect.andThen(Deferred.await(releasePoll)),
      );
      const localSeen = yield* Deferred.make<void>();
      yield* broadcaster.streamStatus({ cwd: "/repo" }).pipe(
        Stream.runForEach((event) =>
          event._tag === "localUpdated" ? Deferred.succeed(localSeen, undefined) : Effect.void,
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(pollStarted);
      state.beforeRemoteStatus = Effect.void;

      state.currentLocalStatus = { ...baseLocalStatus, hasWorkingTreeChanges: true };
      const refresh = yield* broadcaster
        .refreshStatus("/repo", { localOnly: true })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(localSeen);
      yield* Deferred.succeed(releasePoll, undefined);
      yield* Fiber.join(refresh);

      const status = yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.deepStrictEqual(status.pr, remoteStatusWithPr.pr);
      assert.equal(state.remoteStatusCalls, 1);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect(
    "a local-only refresh before any remote read leaves the PR refresh able to read",
    () => {
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: remoteStatusWithPr,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
      };

      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        yield* broadcaster.refreshStatus("/repo", { localOnly: true });

        const remote = yield* broadcaster.refreshPullRequestStatus("/repo");
        assert.deepStrictEqual(remote?.pr, remoteStatusWithPr.pr);
        assert.equal(state.remoteStatusCalls, 1);
      }).pipe(Effect.provide(layerTestFor(state)));
    },
  );

  it.effect("the turn-end PR lookup reuses the upstream read it follows, once", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      remoteStatusReusedDetails: [],
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      yield* broadcaster.refreshLocalStatus("/repo");
      yield* broadcaster.refreshPullRequestStatus("/repo");
      yield* broadcaster.refreshPullRequestStatus("/repo");
      assert.deepStrictEqual(state.remoteStatusReusedDetails, [false, true, false]);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect.each([0, 2])(
    "refreshes merge divergence while a lookup ends with %s commits behind",
    (behindAfterLookup) => {
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: { ...baseRemoteStatus, aheadCount: 2, behindCount: 3 },
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        backgroundWorkEnabled: false,
      };
      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        yield* broadcaster.getStatus({ cwd: "/repo" });
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        state.beforeRemoteStatus = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        const lookup = yield* broadcaster.refreshPullRequestStatus("/repo").pipe(Effect.forkScoped);
        yield* Deferred.await(started);
        state.currentRemoteStatus = { ...baseRemoteStatus, aheadCount: 4, behindCount: 0 };
        yield* broadcaster.refreshLocalStatus("/repo");
        const status = yield* broadcaster.getStatus({ cwd: "/repo" });
        assert.equal(status.aheadCount, 4);
        assert.equal(status.behindCount, 0);
        assert.equal(state.remoteStatusCalls, 1);
        state.currentDivergence = { aheadCount: 4, behindCount: behindAfterLookup };
        state.currentRemoteStatus =
          behindAfterLookup > 0
            ? { ...baseRemoteStatus, ...state.currentDivergence }
            : { ...baseRemoteStatus, aheadCount: 2, behindCount: 3 };
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(lookup);
        const afterLookup = yield* broadcaster.getStatus({ cwd: "/repo" });
        assert.equal(afterLookup.aheadCount, 4);
        assert.equal(afterLookup.behindCount, behindAfterLookup);
      }).pipe(Effect.provide(layerTestFor(state)));
    },
  );

  it.effect("a local-only refresh after a branch switch leaves the PR refresh able to read", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });

      state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/next" };
      const nextBranchRemote: VcsStatusRemoteResult = {
        ...baseRemoteStatus,
        pr: { ...remoteStatusWithPr.pr!, number: 3001, headRef: "feature/next" },
      };
      state.currentRemoteStatus = nextBranchRemote;
      yield* broadcaster.refreshStatus("/repo", { localOnly: true });

      const remote = yield* broadcaster.refreshPullRequestStatus("/repo");
      assert.deepStrictEqual(remote?.pr, nextBranchRemote.pr);
      assert.equal(state.remoteStatusCalls, 2);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("clears the previous branch's remote status after an in-flight PR refresh", () => {
    const remoteReadStarted = Deferred.makeUnsafe<void>();
    const releaseRemoteRead = Deferred.makeUnsafe<void>();
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      beforeRemoteStatus: Effect.void,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      state.beforeRemoteStatus = Deferred.succeed(remoteReadStarted, undefined).pipe(
        Effect.andThen(Deferred.await(releaseRemoteRead)),
      );
      const remoteRefresh = yield* broadcaster
        .refreshPullRequestStatus("/repo")
        .pipe(Effect.forkScoped);
      yield* Deferred.await(remoteReadStarted);
      state.currentLocalStatus = { ...baseLocalStatus, refName: "main" };
      const localRefresh = yield* broadcaster
        .refreshStatus("/repo", { localOnly: true })
        .pipe(Effect.forkScoped);
      yield* Deferred.succeed(releaseRemoteRead, undefined);
      yield* Fiber.join(remoteRefresh);
      yield* Fiber.join(localRefresh);
      state.currentRemoteStatus = baseRemoteStatus;

      const status = yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.equal(status.refName, "main");
      assert.isNull(status.pr);
      assert.equal(status.aheadCount, 0);
      assert.equal(status.behindCount, 0);
      assert.equal(state.remoteStatusCalls, 3);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect.skipIf(!symlinksSupported)(
    "automatically pulls an enabled clean default branch when status detects it is behind",
    () => {
      let remoteStatus: VcsStatusRemoteResult = { ...baseRemoteStatus, behindCount: 2 };
      let pullCalls = 0;
      let configuredWorkspaceRoot = "";
      const localStatus: VcsStatusLocalResult = {
        ...baseLocalStatus,
        isDefaultRef: true,
        refName: "main",
      };
      const layerTest = VcsStatusBroadcaster.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provide(layerBackgroundPolicy(() => true)),
        Layer.provide(
          Layer.succeed(VcsStatusBroadcaster.VcsAutoPullPolicy, {
            isEnabled: (cwd) => Effect.succeed(cwd === configuredWorkspaceRoot),
          }),
        ),
        Layer.provide(
          Layer.mock(GitWorkflowService.GitWorkflowService)({
            localStatus: () => Effect.succeed(localStatus),
            currentBranch: () => Effect.succeed(localStatus.refName),
            readStatusRefreshRefs: () => Effect.succeed("refs"),
            readStatusPoll: () => Effect.succeed(null),
            readRefSnapshot: () => Effect.succeed("refs"),
            remoteStatus: () => Effect.succeed(remoteStatus),
            invalidateLocalStatus: () => Effect.void,
            invalidateRemoteStatus: () => Effect.void,
            invalidateStatus: () => Effect.void,
            autoPullDefaultBranch: (_cwd, expectedBranch) =>
              Effect.sync(() => {
                assert.equal(expectedBranch, "main");
                pullCalls += 1;
                remoteStatus = { ...remoteStatus, behindCount: 0 };
                return { status: "pulled" as const, refName: "main", upstreamRef: "origin/main" };
              }),
          }),
        ),
      );

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const realDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-vcs-auto-pull-real-",
        });
        const linkParent = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-vcs-auto-pull-link-",
        });
        configuredWorkspaceRoot = path.join(linkParent, "repo-link");
        yield* fileSystem.symlink(realDir, configuredWorkspaceRoot);

        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const status = yield* broadcaster.refreshStatus(configuredWorkspaceRoot);

        assert.equal(pullCalls, 1);
        assert.equal(status.behindCount, 0);
      }).pipe(Effect.provide(layerTest));
    },
  );

  it.effect("waits for an automatic pull before pulling manually in the same checkout", () => {
    const driverLayer = GitVcsDriver.layer.pipe(
      Layer.provide(VcsProcess.layer),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-overlapping-pull-" })),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fixture = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const cwd = path.join(fixture, "main");
      const sibling = path.join(fixture, "sibling");
      const nested = path.join(cwd, "nested");
      const git = (cwd: string, ...args: string[]) =>
        driver
          .execute({ operation: "overlappingPull.test.git", cwd, args })
          .pipe(Effect.map((result) => result.stdout.trim()));

      yield* fs.makeDirectory(nested, { recursive: true });
      yield* git(cwd, "init", "-b", "main");
      yield* git(cwd, "config", "user.name", "Test");
      yield* git(cwd, "config", "user.email", "test@example.com");
      yield* git(cwd, "commit", "--allow-empty", "-m", "base");
      yield* git(cwd, "switch", "-c", "upstream");
      yield* fs.writeFileString(path.join(cwd, "remote.txt"), "updated\n");
      yield* git(cwd, "add", "remote.txt");
      yield* git(cwd, "commit", "-m", "upstream change");
      const upstream = yield* git(cwd, "rev-parse", "HEAD");
      yield* git(cwd, "switch", "main");
      yield* git(cwd, "branch", "--set-upstream-to=upstream");
      yield* git(cwd, "worktree", "add", "-b", "other", sibling, "main");
      yield* git(sibling, "branch", "--set-upstream-to=upstream");

      const autoStarted = yield* Deferred.make<void>();
      const releaseAuto = yield* Deferred.make<void>();
      const indexLock = path.join(cwd, ".git", "index.lock");
      let manualEntered = false;
      const driverLayerGated = Layer.succeed(GitVcsDriver.GitVcsDriver, {
        ...driver,
        pullCurrentBranch: (pullCwd) =>
          Effect.gen(function* () {
            if (pullCwd === cwd) {
              // Model Git holding the index lock during a fast-forward checkout.
              yield* Effect.acquireUseRelease(
                fs.writeFileString(indexLock, ""),
                () =>
                  Deferred.succeed(autoStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseAuto)),
                  ),
                () => fs.remove(indexLock).pipe(Effect.orDie),
              ).pipe(Effect.orDie);
            }
            if (pullCwd === nested) manualEntered = true;
            return yield* driver.pullCurrentBranch(pullCwd);
          }),
      });
      const vcsDriver = yield* GitVcsDriver.makeVcsDriver.pipe(Effect.provide(VcsProcess.layer));
      const repositories = new Map(
        yield* Effect.forEach([cwd, nested, sibling], (path) =>
          vcsDriver
            .detectRepository(path)
            .pipe(Effect.map((repository) => [path, repository] as const)),
        ),
      );
      const resolve = ({ cwd }: VcsDriverRegistry.VcsDriverResolveInput) =>
        Effect.succeed({
          kind: "git" as const,
          repository: repositories.get(cwd)!,
          driver: vcsDriver,
        });
      const layerWorkflow = GitWorkflowService.layer.pipe(
        Layer.provide(driverLayerGated),
        Layer.provide(
          Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({ resolve, detect: resolve }),
        ),
        Layer.provide(
          Layer.mock(GitManager.GitManager)({
            localStatus: ({ cwd }) =>
              driver.statusDetailsLocal(cwd).pipe(
                Effect.map((details) => ({
                  ...baseLocalStatus,
                  refName: details.branch,
                  isDefaultRef: details.branch === "main",
                  hasWorkingTreeChanges: details.hasWorkingTreeChanges,
                })),
              ),
            remoteStatus: ({ cwd }) =>
              driver.statusDetailsRemote(cwd, { refreshUpstream: false }).pipe(
                Effect.map(({ hasUpstream, aheadCount, behindCount }) => ({
                  ...baseRemoteStatus,
                  hasUpstream,
                  aheadCount,
                  behindCount,
                })),
              ),
            invalidateLocalStatus: () => Effect.void,
            invalidateRemoteStatus: () => Effect.void,
            invalidateStatus: () => Effect.void,
          }),
        ),
        // Keep the manual call synchronous through checkout lookup so forkChild reaches the lock.
        Layer.provide(
          Layer.succeed(FileSystem.FileSystem, {
            ...fs,
            realPath: (target) =>
              target === cwd || target === sibling ? Effect.succeed(target) : fs.realPath(target),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const workflow = yield* GitWorkflowService.GitWorkflowService;
        const auto = yield* broadcaster.refreshStatus(cwd).pipe(Effect.forkChild);
        yield* Deferred.await(autoStarted);
        const manual = yield* workflow
          .pullCurrentBranch(nested)
          .pipe(Effect.forkChild({ startImmediately: true }));
        assert.isFalse(
          manualEntered,
          "manual Pull entered Git while automatic Pull held index.lock",
        );
        assert.equal((yield* workflow.pullCurrentBranch(sibling)).status, "pulled");
        yield* Deferred.succeed(releaseAuto, undefined);
        assert.equal((yield* Fiber.join(manual)).status, "skipped_up_to_date");
        assert.equal((yield* Fiber.join(auto)).behindCount, 0);
        assert.equal(yield* git(cwd, "rev-parse", "HEAD"), upstream);
        assert.equal(yield* git(cwd, "status", "--porcelain"), "");
        assert.equal(yield* fs.readFileString(path.join(cwd, "remote.txt")), "updated\n");
      }).pipe(
        Effect.provide(
          VcsStatusBroadcaster.layer.pipe(
            Layer.provideMerge(layerWorkflow),
            Layer.provide(layerBackgroundPolicy(() => true)),
            Layer.provide(
              Layer.succeed(VcsStatusBroadcaster.VcsAutoPullPolicy, {
                isEnabled: () => Effect.succeed(true),
              }),
            ),
          ),
        ),
      );
    }).pipe(Effect.provide(driverLayer));
  });

  it.effect("refreshes a loaded cwd without reusing a previous branch's PR", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: { ...baseRemoteStatus, aheadCount: 3, behindCount: 5 },
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      remoteStatusRefreshUpstreamValues: [],
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;

      assert.isNull(yield* broadcaster.refreshPullRequestStatus("/repo"));
      assert.equal(state.remoteStatusCalls, 0);

      yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.equal(state.remoteStatusCalls, 1);

      state.backgroundWorkEnabled = false;
      state.currentRemoteStatus = { ...remoteStatusWithPr, aheadCount: 7 };
      yield* broadcaster.refreshBranchStatus({ cwd: "/repo" });
      const refreshed = yield* broadcaster.refreshPullRequestStatus("/repo");
      assert.deepStrictEqual(refreshed, state.currentRemoteStatus);
      const merged = yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.equal(merged.aheadCount, 7);
      assert.equal(merged.behindCount, 0);
      assert.equal(state.remoteStatusRefreshUpstreamValues?.at(-1), false);
      assert.equal(state.remoteStatusCalls, 2);
      assert.equal(state.remoteInvalidationCalls, 2);

      state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/next" };
      state.currentRemoteStatus = baseRemoteStatus;
      yield* broadcaster.refreshLocalStatus("/repo");
      const refreshedBranch = yield* broadcaster.refreshPullRequestStatus("/repo");
      assert.deepStrictEqual(refreshedBranch, baseRemoteStatus);
      assert.equal(state.remoteStatusCalls, 3);
      const refreshedStatus = yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.equal(refreshedStatus.refName, "feature/next");
      assert.isNull(refreshedStatus.pr);
      assert.equal(state.remoteStatusCalls, 3);
      assert.equal(state.remoteInvalidationCalls, 3);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("a poll that started before the turn-end refresh cannot overwrite its PR", () => {
    const releaseFirstPoll = Deferred.makeUnsafe<void>();
    const firstPollStarted = Deferred.makeUnsafe<void>();
    let remoteReads = 0;
    const layer = VcsStatusBroadcaster.layer.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(layerBackgroundPolicy(() => true)),
      Layer.provide(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          localStatus: () => Effect.succeed(baseLocalStatus),
          currentBranch: () => Effect.succeed(baseLocalStatus.refName),
          readStatusRefreshRefs: () => Effect.succeed("refs"),
          readStatusPoll: () => Effect.succeed(null),
          readRefSnapshot: () => Effect.succeed("refs"),
          remoteStatus: () =>
            Effect.gen(function* () {
              remoteReads += 1;
              if (remoteReads === 2) {
                yield* Deferred.succeed(firstPollStarted, undefined);
                yield* Deferred.await(releaseFirstPoll);
                return baseRemoteStatus;
              }
              return remoteReads === 1 ? baseRemoteStatus : remoteStatusWithPr;
            }),
          invalidateLocalStatus: () => Effect.void,
          invalidateRemoteStatus: () => Effect.void,
          invalidateStatus: () => Effect.void,
        }),
      ),
    );

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });

      const poll = yield* broadcaster.refreshStatus("/repo").pipe(Effect.forkScoped);
      yield* Deferred.await(firstPollStarted);
      const refresh = yield* broadcaster.refreshPullRequestStatus("/repo").pipe(Effect.forkScoped);
      yield* Deferred.succeed(releaseFirstPoll, undefined);
      yield* Fiber.join(poll);
      const refreshed = yield* Fiber.join(refresh);

      assert.deepStrictEqual(refreshed, remoteStatusWithPr);
      const final = yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.deepStrictEqual(final.pr, remoteStatusWithPr.pr);
    }).pipe(Effect.provide(layer));
  });

  it.effect("an initial status read cannot overwrite an explicit refresh", () => {
    const firstReadStarted = Deferred.makeUnsafe<void>();
    const releaseFirstRead = Deferred.makeUnsafe<void>();
    let remoteReads = 0;
    const layer = VcsStatusBroadcaster.layer.pipe(
      Layer.provide(FileSystem.layerNoop({ realPath: (path) => Effect.succeed(path) })),
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(layerBackgroundPolicy(() => true)),
      Layer.provide(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          localStatus: () => Effect.succeed(baseLocalStatus),
          currentBranch: () => Effect.succeed(baseLocalStatus.refName),
          readStatusRefreshRefs: () => Effect.succeed("refs"),
          readStatusPoll: () => Effect.succeed(null),
          readRefSnapshot: () => Effect.succeed("refs"),
          remoteStatus: () =>
            Effect.gen(function* () {
              remoteReads += 1;
              if (remoteReads === 1) {
                yield* Deferred.succeed(firstReadStarted, undefined);
                yield* Deferred.await(releaseFirstRead);
                return baseRemoteStatus;
              }
              return remoteStatusWithPr;
            }),
          invalidateLocalStatus: () => Effect.void,
          invalidateRemoteStatus: () => Effect.void,
          invalidateStatus: () => Effect.void,
        }),
      ),
    );
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const initial = yield* broadcaster.getStatus({ cwd: "/repo" }).pipe(Effect.forkScoped);
      yield* Deferred.await(firstReadStarted);
      const refresh = yield* broadcaster.refreshStatus("/repo").pipe(Effect.forkScoped);
      yield* TestClock.adjust(Duration.zero);
      yield* Deferred.succeed(releaseFirstRead, undefined);
      yield* Fiber.join(initial);
      yield* Fiber.join(refresh);
      assert.deepStrictEqual(
        (yield* broadcaster.getStatus({ cwd: "/repo" })).pr,
        remoteStatusWithPr.pr,
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps the published local snapshot when a refresh remote read fails", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      failRemoteStatus: false,
    };
    const layerTest = VcsStatusBroadcaster.layer.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(layerBackgroundPolicy(() => true)),
      Layer.provide(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          localStatus: () =>
            Effect.sync(() => {
              state.localStatusCalls += 1;
              return state.currentLocalStatus;
            }),
          currentBranch: () => Effect.succeed(state.currentLocalStatus.refName),
          readStatusRefreshRefs: () => Effect.succeed("refs"),
          readStatusPoll: () => Effect.succeed(null),
          readRefSnapshot: () => Effect.succeed("refs"),
          remoteStatus: () =>
            Effect.suspend(() => {
              state.remoteStatusCalls += 1;
              return state.failRemoteStatus
                ? Effect.fail(
                    new GitManagerError({
                      operation: "VcsStatusBroadcaster.test",
                      cwd: "/repo",
                      detail: "remote status failed",
                    }),
                  )
                : Effect.succeed(state.currentRemoteStatus);
            }),
          invalidateLocalStatus: () =>
            Effect.sync(() => {
              state.localInvalidationCalls += 1;
            }),
          invalidateRemoteStatus: () =>
            Effect.sync(() => {
              state.remoteInvalidationCalls += 1;
            }),
          invalidateStatus: () =>
            Effect.sync(() => {
              state.localInvalidationCalls += 1;
              state.remoteInvalidationCalls += 1;
            }),
        }),
      ),
    );

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });

      state.currentLocalStatus = {
        ...baseLocalStatus,
        refName: "feature/partial-refresh",
      };
      state.currentRemoteStatus = {
        ...baseRemoteStatus,
        aheadCount: 3,
      };
      state.failRemoteStatus = true;

      const refreshExit = yield* broadcaster.refreshStatus("/repo").pipe(Effect.exit);
      const snapshot = yield* Stream.runHead(
        broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
      );

      assert.isTrue(Exit.isFailure(refreshExit));
      assert.isTrue(Option.isSome(snapshot));
      const event = Option.getOrThrow(snapshot);
      assert.equal(event._tag, "snapshot");
      if (event._tag === "snapshot") {
        assert.equal(event.local.refName, "feature/partial-refresh");
        assert.isNull(event.remote);
      }
    }).pipe(Effect.provide(layerTest));
  });

  it.effect.skipIf(!symlinksSupported)(
    "normalizes symlinked CWDs before cache lookup and workflow calls",
    () => {
      const seenCwds: string[] = [];
      const state = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: baseRemoteStatus,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
      };
      const layerTest = VcsStatusBroadcaster.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provide(layerBackgroundPolicy(() => true)),
        Layer.provide(
          Layer.mock(GitWorkflowService.GitWorkflowService)({
            localStatus: (input) =>
              Effect.sync(() => {
                seenCwds.push(input.cwd);
                state.localStatusCalls += 1;
                return state.currentLocalStatus;
              }),
            currentBranch: () => Effect.succeed(state.currentLocalStatus.refName),
            remoteStatus: (input) =>
              Effect.sync(() => {
                seenCwds.push(input.cwd);
                state.remoteStatusCalls += 1;
                return state.currentRemoteStatus;
              }),
            invalidateLocalStatus: () =>
              Effect.sync(() => {
                state.localInvalidationCalls += 1;
              }),
            invalidateRemoteStatus: () =>
              Effect.sync(() => {
                state.remoteInvalidationCalls += 1;
              }),
          } satisfies Partial<GitWorkflowService.GitWorkflowService["Service"]>),
        ),
      );

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const realDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-vcs-status-real-",
        });
        const linkParent = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-vcs-status-link-",
        });
        const linkDir = path.join(linkParent, "repo-link");
        yield* fileSystem.symlink(realDir, linkDir);
        const realPath = yield* fileSystem.realPath(realDir);

        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        yield* broadcaster.getStatus({ cwd: linkDir });
        yield* broadcaster.getStatus({ cwd: realDir });

        assert.deepStrictEqual(seenCwds, [realPath, realPath]);
        assert.equal(state.localStatusCalls, 1);
        assert.equal(state.remoteStatusCalls, 1);
      }).pipe(Effect.provide(layerTest));
    },
  );

  it.effect("publishes a checkout's branch before returning, ahead of the remote read", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const subscribed = yield* Deferred.make<void>();
      const localPublished = yield* Deferred.make<VcsStatusLocalResult>();
      const remotePublished = yield* Deferred.make<VcsStatusRemoteResult | null>();
      yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.runForEach((event) => {
          if (event._tag === "snapshot") return Deferred.succeed(subscribed, undefined);
          if (event._tag === "localUpdated") return Deferred.succeed(localPublished, event.local);
          return event.remote === null
            ? Effect.void
            : Deferred.succeed(remotePublished, event.remote);
        }),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);

      const releaseRemote = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.await(releaseRemote);
      state.currentLocalStatus = { ...baseLocalStatus, refName: "main" };
      state.currentRemoteStatus = remoteStatusWithPr;
      yield* broadcaster.refreshAfterCheckout("/repo");

      assert.equal((yield* Deferred.await(localPublished)).refName, "main");
      assert.isFalse(yield* Deferred.isDone(remotePublished));

      yield* Deferred.succeed(releaseRemote, undefined);
      assert.deepStrictEqual(yield* Deferred.await(remotePublished), remoteStatusWithPr);
      assert.equal((yield* broadcaster.getStatus({ cwd: "/repo" })).pr?.number, 2978);
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  });

  it.effect("a remote poll refreshes Changes totals when divergence counts stay the same", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: {
        ...baseLocalStatus,
        branchChanges: { baseRef: "origin/main", insertions: 745, deletions: 24 },
      },
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const subscribed = yield* Deferred.make<void>();
      const polled = yield* Deferred.make<void>();
      yield* broadcaster.streamStatus({ cwd: "/repo" }).pipe(
        Stream.runForEach((event) => {
          if (event._tag === "snapshot") return Deferred.succeed(subscribed, undefined);
          if (event._tag === "remoteUpdated") return Deferred.succeed(polled, undefined);
          return Effect.void;
        }),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);
      state.currentLocalStatus = {
        ...baseLocalStatus,
        branchChanges: { baseRef: "origin/main", insertions: 107, deletions: 4 },
      };
      state.currentRemoteStatus = remoteStatusWithPr;
      yield* TestClock.adjust("30 seconds");
      yield* Deferred.await(polled);
      const status = yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.deepStrictEqual(status.branchChanges, state.currentLocalStatus.branchChanges);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("a remote poll publishes a new ref revision when only refs moved", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      refsGeneration: 1,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const remoteUpdates = yield* Queue.unbounded<VcsStatusRemoteResult | null>();
      const subscribed = yield* Deferred.make<void>();
      yield* broadcaster.streamStatus({ cwd: "/repo" }).pipe(
        Stream.runForEach((event) => {
          if (event._tag === "snapshot") return Deferred.succeed(subscribed, undefined);
          if (event._tag === "remoteUpdated") return Queue.offer(remoteUpdates, event.remote);
          return Effect.void;
        }),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);
      yield* TestClock.adjust("30 seconds");
      assert.deepStrictEqual(yield* Queue.take(remoteUpdates), {
        ...baseRemoteStatus,
        refsRevision: 1,
      });
      state.refsGeneration = 2;
      yield* TestClock.adjust("30 seconds");
      assert.deepStrictEqual(yield* Queue.take(remoteUpdates), {
        ...baseRemoteStatus,
        refsRevision: 2,
      });
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("a remote poll that moves no ref does not re-read local status", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const subscribed = yield* Deferred.make<void>();
      const remoteUpdates = yield* Queue.unbounded<void>();
      yield* broadcaster.streamStatus({ cwd: "/repo" }).pipe(
        Stream.runForEach((event) => {
          if (event._tag === "snapshot") return Deferred.succeed(subscribed, undefined);
          if (event._tag === "remoteUpdated") return Queue.offer(remoteUpdates, undefined);
          return Effect.void;
        }),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);
      state.currentRemoteStatus = remoteStatusWithPr;
      yield* TestClock.adjust("30 seconds");
      yield* Queue.take(remoteUpdates);
      const localCalls = state.localStatusCalls;
      const remoteCalls = state.remoteStatusCalls;

      state.currentRemoteStatus = baseRemoteStatus;
      yield* TestClock.adjust("30 seconds");
      yield* Queue.take(remoteUpdates);
      assert.equal(state.remoteStatusCalls, remoteCalls + 1);
      assert.equal(state.localStatusCalls, localCalls);

      state.refSnapshot = "fetched";
      state.currentRemoteStatus = remoteStatusWithPr;
      yield* TestClock.adjust("30 seconds");
      yield* Queue.take(remoteUpdates);
      assert.equal(state.localStatusCalls, localCalls + 1);

      const lookupStarted = yield* Deferred.make<void>();
      const finishLookup = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.succeed(lookupStarted, undefined).pipe(
        Effect.andThen(Deferred.await(finishLookup)),
      );
      state.recheckPollStamp = Effect.sync(() => state.refSnapshot ?? null);
      state.currentRemoteStatus = baseRemoteStatus;
      const tick = yield* TestClock.adjust("30 seconds").pipe(Effect.forkScoped);
      yield* Deferred.await(lookupStarted);
      state.refSnapshot = "base-moved-during-lookup";
      state.currentLocalStatus = {
        ...baseLocalStatus,
        branchChanges: { baseRef: "origin/main", insertions: 1, deletions: 0 },
      };
      yield* Deferred.succeed(finishLookup, undefined);
      yield* Fiber.join(tick);
      yield* Queue.take(remoteUpdates);
      assert.equal(state.localStatusCalls, localCalls + 2);
      assert.deepStrictEqual(
        (yield* broadcaster.getStatus({ cwd: "/repo" })).branchChanges,
        state.currentLocalStatus.branchChanges,
      );
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  });

  it.effect("backs off idle remote polls and resumes the interval after a change", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const subscribed = yield* Deferred.make<void>();
      yield* broadcaster.streamStatus({ cwd: "/repo" }).pipe(
        Stream.runForEach((event) =>
          event._tag === "snapshot" ? Deferred.succeed(subscribed, undefined) : Effect.void,
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);
      // Adjusting the clock runs each woken tick until it sleeps again.
      const pollsOverTicks = Effect.fn(function* (ticks: number) {
        const polled: Array<boolean> = [];
        for (let index = 0; index < ticks; index++) {
          const before = state.remoteStatusCalls;
          yield* TestClock.adjust("30 seconds");
          polled.push(state.remoteStatusCalls > before);
        }
        return polled;
      });

      // The first poll publishes the fetched remote status; each unchanged poll after it doubles
      // the wait: 1, 2, 4, then 8 intervals.
      const idle = [true, true, false, true, false, false, false, true];
      assert.deepStrictEqual(yield* pollsOverTicks(16), [...idle, ...Array(7).fill(false), true]);

      state.currentLocalStatus = { ...baseLocalStatus, hasWorkingTreeChanges: true };
      yield* broadcaster.refreshLocalStatus("/repo");
      assert.deepStrictEqual(yield* pollsOverTicks(3), [true, true, false]);
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  });

  it.effect("marks background poll spans routine but not an explicit refresh", () => {
    const routineReads: Array<boolean> = [];
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      beforeRemoteStatus: Effect.flatMap(References.TracerSpanAnnotations, (annotations) =>
        Effect.sync(() => {
          routineReads.push(annotations["t3.trace.routine"] === true);
        }),
      ),
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.refreshStatus("/repo");
      assert.deepStrictEqual(routineReads, [false]);

      const subscribed = yield* Deferred.make<void>();
      const remoteUpdates = yield* Queue.unbounded<void>();
      yield* broadcaster.streamStatus({ cwd: "/repo" }).pipe(
        Stream.runForEach((event) => {
          if (event._tag === "snapshot") return Deferred.succeed(subscribed, undefined);
          if (event._tag === "remoteUpdated") return Queue.offer(remoteUpdates, undefined);
          return Effect.void;
        }),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);
      routineReads.length = 0;
      state.currentRemoteStatus = remoteStatusWithPr;
      yield* TestClock.adjust("30 seconds");
      yield* Queue.take(remoteUpdates);
      assert.isTrue(routineReads.length > 0 && routineReads.every(Boolean));
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  });

  it.effect("reads Changes totals only while a subscriber shows them", () => {
    const branchChanges = { baseRef: "origin/main", insertions: 3, deletions: 1 };
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: { ...baseLocalStatus, branchChanges },
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      localStatusBranchChanges: [],
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const paletteEvents = yield* Queue.unbounded<VcsStatusStreamEvent>();
      yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.runForEach((event) => Queue.offer(paletteEvents, event)),
        Effect.forkScoped,
      );
      const paletteSnapshot = yield* Queue.take(paletteEvents);
      assert.strictEqual(paletteSnapshot._tag, "snapshot");
      if (paletteSnapshot._tag === "snapshot") {
        assert.isUndefined(paletteSnapshot.local.branchChanges);
      }
      yield* broadcaster.refreshLocalStatus("/repo");
      assert.deepStrictEqual(state.localStatusBranchChanges, [false, false]);

      const headerScope = yield* Scope.make();
      const headerEvents = yield* Queue.unbounded<VcsStatusStreamEvent>();
      yield* broadcaster.streamStatus({ cwd: "/repo" }).pipe(
        Stream.runForEach((event) => Queue.offer(headerEvents, event)),
        Effect.forkIn(headerScope),
      );
      const headerSnapshot = yield* Queue.take(headerEvents);
      assert.strictEqual(headerSnapshot._tag, "snapshot");
      if (headerSnapshot._tag === "snapshot") {
        assert.deepStrictEqual(headerSnapshot.local.branchChanges, branchChanges);
      }
      const paletteUpdate = yield* Queue.take(paletteEvents);
      assert.strictEqual(paletteUpdate._tag, "localUpdated");
      if (paletteUpdate._tag === "localUpdated") {
        assert.deepStrictEqual(paletteUpdate.local.branchChanges, branchChanges);
      }
      // The header's first remote poll also rereads local status.
      while ((yield* Queue.take(headerEvents))._tag !== "remoteUpdated") {}
      const turnEnd = yield* broadcaster.refreshLocalStatus("/repo");
      assert.deepStrictEqual(turnEnd.branchChanges, branchChanges);

      yield* Scope.close(headerScope, Exit.void);
      yield* broadcaster.refreshLocalStatus("/repo");
      assert.deepStrictEqual(state.localStatusBranchChanges, [
        false,
        false,
        true,
        true,
        true,
        false,
      ]);
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  });

  it.effect("a light refresh that a header joins mid-read publishes Changes totals", () => {
    const branchChanges = { baseRef: "origin/main", insertions: 3, deletions: 1 };
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: { ...baseLocalStatus, branchChanges },
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      localStatusBranchChanges: [],
      fileSystem: FileSystem.makeNoop({ realPath: (cwd) => Effect.succeed(cwd) }),
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const subscribeHeader = Effect.fn("subscribeHeader")(function* (scope: Scope.Scope) {
        const events = yield* Queue.unbounded<VcsStatusStreamEvent>();
        yield* broadcaster.streamStatus({ cwd: "/repo" }).pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkIn(scope, { startImmediately: true }),
        );
        return events;
      });
      const firstHeader = yield* Scope.make();
      const firstEvents = yield* subscribeHeader(firstHeader);
      while ((yield* Queue.take(firstEvents))._tag !== "remoteUpdated") {}
      yield* Scope.close(firstHeader, Exit.void);

      const readStarted = yield* Deferred.make<void>();
      const finishRead = yield* Deferred.make<void>();
      state.beforeLocalStatus = Deferred.succeed(readStarted, undefined).pipe(
        Effect.andThen(Deferred.await(finishRead)),
      );
      const turnEnd = yield* broadcaster.refreshLocalStatus("/repo").pipe(Effect.forkScoped);
      yield* Deferred.await(readStarted);
      // Starting immediately registers the header's demand before it waits behind the read.
      const secondEvents = yield* subscribeHeader(yield* Scope.make());
      yield* Deferred.succeed(finishRead, undefined);
      const snapshot = yield* Queue.take(secondEvents);
      assert.strictEqual(snapshot._tag, "snapshot");
      if (snapshot._tag === "snapshot") {
        assert.deepStrictEqual(snapshot.local.branchChanges, branchChanges);
      }

      assert.deepStrictEqual((yield* Fiber.join(turnEnd)).branchChanges, branchChanges);
      // The header then reads its own snapshot, since its subscription starts after the refresh.
      assert.deepStrictEqual(state.localStatusBranchChanges?.slice(-3), [false, true, true]);
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  });

  it.effect("an explicit refresh reads local totals after the fetch", () => {
    return Effect.gen(function* () {
      const fetchStarted = yield* Deferred.make<void>();
      const finishFetch = yield* Deferred.make<void>();
      let local: VcsStatusLocalResult = {
        ...baseLocalStatus,
        branchChanges: { baseRef: "origin/main", insertions: 745, deletions: 24 },
      };
      let cachedLocal: VcsStatusLocalResult | undefined;
      let refSnapshot = "before";
      const readLocalStatus = () => Effect.sync(() => (cachedLocal ??= local));
      const layerTest = VcsStatusBroadcaster.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provide(layerBackgroundPolicy(() => true)),
        Layer.provide(
          Layer.mock(GitWorkflowService.GitWorkflowService)({
            localStatus: readLocalStatus,
            invalidateStatus: () =>
              Effect.sync(() => {
                cachedLocal = undefined;
              }),
            invalidateLocalStatus: () =>
              Effect.sync(() => {
                cachedLocal = undefined;
              }),
            currentBranch: () => Effect.succeed(baseLocalStatus.refName),
            invalidateRemoteStatus: () => Effect.void,
            readStatusRefreshRefs: () => Effect.sync(() => refSnapshot),
            readRefSnapshot: () => Effect.sync(() => refSnapshot),
            remoteStatus: () =>
              Deferred.succeed(fetchStarted, undefined).pipe(
                Effect.andThen(Deferred.await(finishFetch)),
                Effect.as(baseRemoteStatus),
              ),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const refresh = yield* broadcaster.refreshStatus("/repo").pipe(Effect.forkScoped);
        yield* Deferred.await(fetchStarted);
        // Another reader can refill the local cache while fetch is still running.
        yield* readLocalStatus();
        local = {
          ...baseLocalStatus,
          branchChanges: { baseRef: "origin/main", insertions: 0, deletions: 0 },
        };
        refSnapshot = "after";
        yield* Deferred.succeed(finishFetch, undefined);
        const status = yield* Fiber.join(refresh);
        assert.deepStrictEqual(status.branchChanges, local.branchChanges);
      }).pipe(Effect.provide(layerTest));
    });
  });

  it.effect("an explicit refresh re-reads local totals only after refs moved", () => {
    const totals = (insertions: number): VcsStatusLocalResult => ({
      ...baseLocalStatus,
      branchChanges: { baseRef: "origin/main", insertions, deletions: 0 },
    });
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: totals(745),
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      digestReads: [],
    };
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const subscribed = yield* Deferred.make<void>();
      const updates: Array<VcsStatusStreamEvent["_tag"]> = [];
      const receivedUpdates = yield* Deferred.make<void>();
      // The subscription stays open so every refresh below runs while totals are watched.
      yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.runForEach((event) => {
          if (event._tag === "snapshot") return Deferred.succeed(subscribed, undefined);
          updates.push(event._tag);
          return updates.length === 4 ? Deferred.succeed(receivedUpdates, undefined) : Effect.void;
        }),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);

      state.localStatusCalls = 0;
      const unmoved = yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.localStatusCalls, 1);
      assert.isString(unmoved.refsDigest);

      state.localStatusCalls = 0;
      state.beforeRemoteStatus = Effect.sync(() => {
        state.worktreeStamp = "feature in /linked";
      });
      const worktreeChanged = yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.localStatusCalls, 1);
      assert.isString(worktreeChanged.refsDigest);
      assert.notEqual(worktreeChanged.refsDigest, unmoved.refsDigest);

      state.localStatusCalls = 0;
      state.beforeRemoteStatus = Effect.sync(() => {
        state.worktreeStamp = null;
      });
      const worktreesUnreadable = yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.localStatusCalls, 1);
      assert.isUndefined(worktreesUnreadable.refsDigest);
      state.worktreeStamp = "feature in /linked";

      state.localStatusCalls = 0;
      state.currentRemoteStatus = baseRemoteStatus;
      state.beforeRemoteStatus = Effect.sync(() => {
        state.currentLocalStatus = totals(0);
        state.refSnapshot = "moved";
      });
      const moved = yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.localStatusCalls, 2);
      assert.deepStrictEqual(moved.branchChanges, totals(0).branchChanges);
      assert.isString(moved.refsDigest);
      assert.notEqual(moved.refsDigest, unmoved.refsDigest);
      yield* Deferred.await(receivedUpdates);
      assert.deepStrictEqual(
        updates,
        // The first refresh adds the totals this palette-style subscription skipped.
        ["localUpdated", "remoteUpdated", "remoteUpdated", "localUpdated"],
      );

      state.localStatusCalls = 0;
      state.refSnapshot = null;
      delete state.beforeRemoteStatus;
      const unreadable = yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.localStatusCalls, 2);
      assert.isUndefined(unreadable.refsDigest);
      assert.deepStrictEqual(state.digestReads, ["refs", "refs", "refs", "moved"]);
    }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
  });

  it.effect("publishes local status while an earlier lookup holds the remote lock", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const subscribed = yield* Deferred.make<void>();
      const published = yield* Deferred.make<VcsStatusLocalResult>();
      yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.runForEach((event) => {
          if (event._tag === "snapshot") return Deferred.succeed(subscribed, undefined);
          if (event._tag === "localUpdated") return Deferred.succeed(published, event.local);
          return Effect.void;
        }),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const earlier = yield* broadcaster.refreshPullRequestStatus("/repo").pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      state.currentLocalStatus = { ...baseLocalStatus, hasWorkingTreeChanges: true };
      const completed = yield* Deferred.make<void>();
      const refresh = yield* broadcaster
        .refreshStatus("/repo")
        .pipe(Effect.ensuring(Deferred.succeed(completed, undefined)), Effect.forkScoped);

      assert.deepStrictEqual(yield* Deferred.await(published), state.currentLocalStatus);
      assert.isFalse(yield* Deferred.isDone(completed));
      assert.isFalse(yield* Deferred.isDone(release));
      state.currentRemoteStatus = remoteStatusWithPr;
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(earlier);
      const status = yield* Fiber.join(refresh);
      assert.isTrue(status.hasWorkingTreeChanges);
      assert.deepStrictEqual(status.pr, remoteStatusWithPr.pr);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("publishes local changes before a remote error and propagates that error", () => {
    const remoteError = new GitManagerError({
      operation: "VcsStatusBroadcaster.remoteStatus",
      cwd: "/repo",
      detail: "The controlled remote lookup failed.",
    });
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const subscribed = yield* Deferred.make<void>();
      const published = yield* Deferred.make<VcsStatusLocalResult>();
      yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.runForEach((event) => {
          if (event._tag === "snapshot") return Deferred.succeed(subscribed, undefined);
          if (event._tag === "localUpdated") return Deferred.succeed(published, event.local);
          return Effect.void;
        }),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const completed = yield* Deferred.make<void>();
      state.beforeLocalStatus = Deferred.await(started);
      state.beforeRemoteStatus = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      state.currentLocalStatus = { ...baseLocalStatus, hasWorkingTreeChanges: true };
      state.remoteStatusError = remoteError;
      const refresh = yield* broadcaster
        .refreshStatus("/repo")
        .pipe(
          Effect.result,
          Effect.ensuring(Deferred.succeed(completed, undefined)),
          Effect.forkScoped,
        );
      yield* Deferred.await(started);
      yield* Deferred.await(published);
      assert.isFalse(yield* Deferred.isDone(completed));
      const pending = Option.getOrThrow(
        yield* Stream.runHead(broadcaster.streamStatus({ cwd: "/repo", includeRemote: false })),
      );
      assert.equal(pending._tag, "snapshot");
      if (pending._tag === "snapshot") assert.isTrue(pending.local.hasWorkingTreeChanges);
      yield* Deferred.succeed(release, undefined);
      const result = yield* Fiber.join(refresh);
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") assert.strictEqual(result.failure, remoteError);
      const cached = yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.isTrue(cached.hasWorkingTreeChanges);
      assert.deepStrictEqual(cached.pr, remoteStatusWithPr.pr);
      assert.deepStrictEqual(yield* Deferred.await(published), state.currentLocalStatus);

      const branchError = new GitCommandError({
        operation: "currentBranch",
        command: "git symbolic-ref",
        cwd: "/repo",
        detail: "Branch read failed.",
      });
      const branchStarted = yield* Deferred.make<void>();
      const finishLocal = yield* Deferred.make<void>();
      state.currentLocalStatus = baseLocalStatus;
      state.beforeLocalStatus = Deferred.await(finishLocal);
      state.branchRead = () =>
        Deferred.succeed(branchStarted, undefined).pipe(Effect.andThen(Effect.fail(branchError)));
      const retry = yield* broadcaster.refreshStatus("/repo").pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(branchStarted);
      yield* TestClock.adjust(0);
      assert.isUndefined(retry.pollUnsafe());
      yield* Deferred.succeed(finishLocal, undefined);
      assert.strictEqual(yield* Fiber.join(retry), branchError);
      delete state.branchRead;
      assert.isFalse((yield* broadcaster.getStatus({ cwd: "/repo" })).hasWorkingTreeChanges);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect.each(["getStatus", "refreshStatus", "autoPull", "autoPullFailure"] as const)(
    "%s keeps response parts consistent when local state changes after the remote cache write",
    (operation) => {
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: { ...remoteStatusWithPr, aheadCount: 3, behindCount: 5 },
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        fileSystem: FileSystem.makeNoop({ realPath: (cwd) => Effect.succeed(cwd) }),
      };
      const autoPull = operation === "autoPull" || operation === "autoPullFailure";
      if (autoPull) {
        state.currentLocalStatus = { ...baseLocalStatus, isDefaultRef: true };
        state.currentRemoteStatus = { ...remoteStatusWithPr, aheadCount: 0, behindCount: 5 };
        state.autoPullDefaultBranch = () =>
          operation === "autoPullFailure"
            ? Effect.fail(
                new GitCommandError({
                  operation: "test.pull",
                  command: "pull",
                  cwd: "/repo",
                  detail: "Pull failed.",
                }),
              )
            : Effect.succeed({
                status: "pulled",
                refName: "feature/status-broadcast",
                upstreamRef: "origin/main",
              });
      }
      const layerTest = layerTestFor(state).pipe(
        Layer.provide(
          Layer.succeed(VcsStatusBroadcaster.VcsAutoPullPolicy, {
            isEnabled: () => Effect.succeed(autoPull),
          }),
        ),
      );
      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        let switched = false;
        let remoteWritten = false;
        const writeCompleted = yield* Deferred.make<void>();
        const localRefresh = yield* Effect.gen(function* () {
          yield* Deferred.await(writeCompleted);
          state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/next-status" };
          yield* broadcaster.refreshLocalStatus("/repo");
          switched = true;
        }).pipe(Effect.forkScoped);
        const scheduler = new Scheduler.MixedScheduler();
        const shouldYield = scheduler.shouldYield.bind(scheduler);
        scheduler.shouldYield = (fiber) => (remoteWritten && !switched) || shouldYield(fiber);
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (time, exit) => {
              end(time, exit);
              if (
                options.name !== "VcsStatusBroadcaster.updateCachedRemoteStatus" ||
                remoteWritten
              ) {
                return;
              }
              // Yield this reader after its write until the local refresh finishes.
              remoteWritten = true;
              Deferred.doneUnsafe(writeCompleted, Effect.void);
            };
            return span;
          },
        });
        const status = yield* (
          operation === "getStatus"
            ? broadcaster.getStatus({ cwd: "/repo" })
            : broadcaster.refreshStatus("/repo")
        ).pipe(Effect.withTracer(tracer), Effect.provideService(Scheduler.Scheduler, scheduler));
        yield* Fiber.join(localRefresh);
        assert.isTrue(switched);
        assert.equal(status.refName, "feature/next-status");
        assert.isNull(status.pr);
        assert.equal(status.aheadCount, 0);
        assert.equal(status.behindCount, 0);
      }).pipe(Effect.provide(layerTest));
    },
  );

  it.effect("recovers a discarded branch lookup on the next turn-end refresh", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: { ...remoteStatusWithPr, aheadCount: 3, behindCount: 5 },
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const lookup = yield* broadcaster.getStatus({ cwd: "/repo" }).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/next-status" };
      yield* Deferred.succeed(release, undefined);
      const discarded = yield* Fiber.join(lookup);
      assert.equal(discarded.refName, state.currentLocalStatus.refName);
      assert.isNull(discarded.pr);
      assert.equal(discarded.aheadCount, 0);
      assert.equal(discarded.behindCount, 0);
      const snapshot = Option.getOrThrow(
        yield* Stream.runHead(broadcaster.streamStatus({ cwd: "/repo", includeRemote: false })),
      );
      assert.equal(snapshot._tag, "snapshot");
      if (snapshot._tag === "snapshot") assert.isNull(snapshot.remote);

      state.beforeRemoteStatus = Effect.void;
      state.currentRemoteStatus = {
        ...baseRemoteStatus,
        aheadCount: 2,
        pr: { ...remoteStatusWithPr.pr!, number: 2979, headRef: "feature/next-status" },
      };
      state.backgroundWorkEnabled = false;
      const recovered = yield* broadcaster.refreshPullRequestStatus("/repo");
      assert.deepStrictEqual(recovered, state.currentRemoteStatus);
      const cached = yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.equal(cached.refName, state.currentLocalStatus.refName);
      assert.deepStrictEqual(cached.pr, state.currentRemoteStatus.pr);
      assert.equal(cached.aheadCount, 2);
      assert.equal(state.remoteStatusCalls, 2);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("a terminal checkout publishes the new branch without waiting for a poll", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gitDir = yield* fs.makeTempDirectoryScoped({ prefix: "vcs-head-watch-" });
      const headPath = path.join(gitDir, "HEAD");
      yield* fs.writeFileString(headPath, "ref: refs/heads/main\n");
      const state = {
        currentLocalStatus: { ...baseLocalStatus, isDefaultRef: true, refName: "main" },
        currentRemoteStatus: remoteStatusWithPr as VcsStatusRemoteResult | null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        remoteStatusRefreshUpstreamValues: [] as Array<boolean | undefined>,
        headPath,
      };

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const clientStates: Array<VcsStatusResult> = [];
        const polled = yield* Deferred.make<void>();
        const checkedOut = yield* Deferred.make<void>();
        yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) =>
          Effect.gen(function* () {
            const next = applyGitStatusStreamEvent(clientStates.at(-1) ?? null, event);
            clientStates.push(next);
            if (next.refsRevision !== undefined) yield* Deferred.succeed(polled, undefined);
            // The refresh ends with the new branch's remote, after its local update.
            if (event._tag === "remoteUpdated" && event.remote && next.refName === "repro") {
              yield* Deferred.succeed(checkedOut, undefined);
            }
          }),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(polled);

        // What `git switch -c repro` does to HEAD, with the test clock never advanced.
        state.currentLocalStatus = { ...baseLocalStatus, isDefaultRef: false, refName: "repro" };
        state.currentRemoteStatus = { ...baseRemoteStatus, hasUpstream: false };
        const lockPath = path.join(gitDir, "HEAD.lock");
        yield* fs.writeFileString(lockPath, "ref: refs/heads/repro\n");
        yield* fs.rename(lockPath, headPath);
        yield* Deferred.await(checkedOut);

        assert.deepStrictEqual(
          clientStates.filter((status) => status.refName === "repro").map((status) => status.pr),
          [null, null],
        );
        assert.strictEqual(clientStates.at(-1)?.refsRevision, 1);
        // A checkout must not trigger a network fetch.
        assert.deepStrictEqual(state.remoteStatusRefreshUpstreamValues.slice(1), [false]);
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a terminal checkout updates branch-only subscribers without full status", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gitDir = yield* fs.makeTempDirectoryScoped({ prefix: "vcs-head-watch-" });
      const headPath = path.join(gitDir, "HEAD");
      yield* fs.writeFileString(headPath, "ref: refs/heads/main\n");
      const state = {
        currentLocalStatus: { ...baseLocalStatus, refName: "main" },
        currentRemoteStatus: null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        headPath,
      };

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const branches = yield* Stream.toPull(broadcaster.streamBranchStatus({ cwd: "/repo" }));
        assert.deepEqual(yield* branches, [{ refName: "main", isRepo: true }]);

        state.currentLocalStatus = { ...baseLocalStatus, refName: "repro" };
        const lockPath = path.join(gitDir, "HEAD.lock");
        yield* fs.writeFileString(lockPath, "ref: refs/heads/repro\n");
        yield* fs.rename(lockPath, headPath);

        assert.deepEqual(yield* branches, [{ refName: "repro", isRepo: true }]);
        assert.equal(state.localStatusCalls, 0);
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("a terminal git init and checkout update a plain folder's subscribers", () =>
    Effect.gen(function* () {
      const cwd = "/project";
      const gitDir = `${cwd}/.git`;
      const projectEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const gitDirEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
      let headPathReads = 0;
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: { ...baseLocalStatus, isRepo: false, refName: null },
        currentRemoteStatus: null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        // The watch start, the probe once the project watch is ready, and the probe for the
        // `.git` event find no repository: Git has not finished writing it.
        beforeHeadPath: Effect.sync(() => {
          if (++headPathReads > 3) state.headPath = `${gitDir}/HEAD`;
        }),
        fileSystem: FileSystem.makeNoop({
          realPath: (target) => Effect.succeed(target),
          watch: (target, options) =>
            Stream.fromQueue(target === cwd ? projectEvents : gitDirEvents).pipe(
              Stream.onStart(Effect.sync(() => options?.onReady?.())),
            ),
        }),
      };

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const branches = yield* Stream.toPull(broadcaster.streamBranchStatus({ cwd }));
        assert.deepEqual(yield* branches, [{ refName: null, isRepo: false }]);

        // Git wrote HEAD before its directory was watched, so no HEAD event arrives.
        state.currentLocalStatus = { ...baseLocalStatus, refName: "main" };
        yield* Queue.offer(projectEvents, { _tag: "Create", path: gitDir });
        assert.deepEqual(yield* branches, [{ refName: "main", isRepo: true }]);

        state.currentLocalStatus = { ...baseLocalStatus, refName: "topic" };
        yield* Queue.offer(gitDirEvents, { _tag: "Update", path: `${gitDir}/HEAD` });
        assert.deepEqual(yield* branches, [{ refName: "topic", isRepo: true }]);
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }),
  );

  it.live("a terminal commit or soft reset refreshes local-only Changes totals", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gitDir = yield* fs.makeTempDirectoryScoped({ prefix: "vcs-head-watch-" });
      const headPath = path.join(gitDir, "HEAD");
      yield* fs.writeFileString(headPath, "ref: refs/heads/main\n");
      yield* fs.makeDirectory(path.join(gitDir, "refs", "heads"), { recursive: true });
      const dirty: VcsStatusLocalResult = {
        ...baseLocalStatus,
        refName: "main",
        hasWorkingTreeChanges: true,
        workingTree: {
          files: [{ path: "lib.txt", insertions: 40, deletions: 0 }],
          insertions: 40,
          deletions: 0,
        },
      };
      const state = {
        currentLocalStatus: dirty,
        currentRemoteStatus: null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        headPath,
      };

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const clean = yield* Deferred.make<void>();
        const restored = yield* Deferred.make<void>();
        const subscribed = yield* Deferred.make<void>();
        let latest: VcsStatusResult | null = null;
        let cleared = false;
        // The collapsed repository row in Thread Details subscribes like this.
        yield* Stream.runForEach(
          broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
          (event) =>
            Effect.gen(function* () {
              latest = applyGitStatusStreamEvent(latest, event);
              yield* Deferred.succeed(subscribed, undefined);
              if (latest.workingTree.files.length === 0) {
                cleared = true;
                yield* Deferred.succeed(clean, undefined);
              } else if (
                cleared &&
                latest.workingTree.insertions === 40 &&
                latest.workingTree.files.length === 1
              ) {
                yield* Deferred.succeed(restored, undefined);
              }
            }),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(subscribed);

        // What `git commit` in a terminal does: the index and the branch ref move, HEAD does not.
        state.currentLocalStatus = { ...baseLocalStatus, refName: "main" };
        const indexLock = path.join(gitDir, "index.lock");
        yield* fs.writeFileString(indexLock, "index");
        yield* fs.rename(indexLock, path.join(gitDir, "index"));
        const refLock = path.join(gitDir, "refs", "heads", "main.lock");
        yield* fs.writeFileString(refLock, "88a38bfa\n");
        yield* fs.rename(refLock, path.join(gitDir, "refs", "heads", "main"));

        const result = yield* Deferred.await(clean).pipe(Effect.timeoutOption("3 seconds"));
        assert.isTrue(Option.isSome(result), "the row kept the committed change counts");

        // What `git reset --soft` does: HEAD and index stay put; HEAD.lock unlinks after the ref moves.
        state.currentLocalStatus = dirty;
        const origHeadLock = path.join(gitDir, "ORIG_HEAD.lock");
        yield* fs.writeFileString(origHeadLock, "88a38bfa\n");
        yield* fs.rename(origHeadLock, path.join(gitDir, "ORIG_HEAD"));
        const headLock = path.join(gitDir, "HEAD.lock");
        yield* fs.writeFileString(headLock, "");
        yield* fs.writeFileString(refLock, "4b825dc6\n");
        yield* fs.rename(refLock, path.join(gitDir, "refs", "heads", "main"));
        yield* fs.remove(headLock);

        yield* Deferred.await(restored);
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "a terminal checkout or soft reset in a reftable repository refreshes local status",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const commonDir = yield* fs.makeTempDirectoryScoped({ prefix: "vcs-reftable-watch-" });
        const gitDir = path.join(commonDir, "worktrees", "feature");
        const headPath = path.join(gitDir, "HEAD");
        const headReftableDir = path.join(gitDir, "reftable");
        const commonReftableDir = path.join(commonDir, "reftable");
        const headTablesList = path.join(headReftableDir, "tables.list");
        const commonTablesList = path.join(commonReftableDir, "tables.list");
        yield* fs.makeDirectory(headReftableDir, { recursive: true });
        yield* fs.makeDirectory(commonReftableDir, { recursive: true });
        yield* fs.writeFileString(headPath, "ref: refs/heads/.invalid\n");
        yield* fs.writeFileString(path.join(gitDir, "commondir"), "../..\n");
        yield* fs.writeFileString(headTablesList, "0x000000000001-0x000000000001-00000001.ref\n");
        yield* fs.writeFileString(commonTablesList, "0x000000000001-0x000000000001-00000001.ref\n");
        const dirty: VcsStatusLocalResult = {
          ...baseLocalStatus,
          isDefaultRef: false,
          refName: "topic",
          hasWorkingTreeChanges: true,
          workingTree: {
            files: [{ path: "lib.txt", insertions: 40, deletions: 0 }],
            insertions: 40,
            deletions: 0,
          },
        };
        const state: Parameters<typeof layerTestFor>[0] = {
          currentLocalStatus: { ...baseLocalStatus, refName: "main" },
          currentRemoteStatus: null,
          localStatusCalls: 0,
          remoteStatusCalls: 0,
          localInvalidationCalls: 0,
          remoteInvalidationCalls: 0,
          headPath,
        };

        yield* Effect.gen(function* () {
          const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
          const subscribed = yield* Deferred.make<void>();
          const switched = yield* Deferred.make<void>();
          const restored = yield* Deferred.make<void>();
          let latest: VcsStatusResult | null = null;
          yield* Stream.runForEach(
            broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
            (event) =>
              Effect.gen(function* () {
                latest = applyGitStatusStreamEvent(latest, event);
                yield* Deferred.succeed(subscribed, undefined);
                if (latest.refName === "topic" && latest.workingTree.files.length === 0) {
                  yield* Deferred.succeed(switched, undefined);
                } else if (
                  latest.refName === "topic" &&
                  latest.workingTree.insertions === 40 &&
                  latest.workingTree.files.length === 1
                ) {
                  yield* Deferred.succeed(restored, undefined);
                }
              }),
          ).pipe(Effect.forkScoped);
          yield* Deferred.await(subscribed);

          // Per-worktree HEAD moves atomically replace <headDir>/reftable/tables.list.
          state.currentLocalStatus = { ...baseLocalStatus, isDefaultRef: false, refName: "topic" };
          const headTablesLock = path.join(headReftableDir, "tables.list.lock");
          yield* fs.writeFileString(headTablesLock, "0x000000000001-0x000000000002-00000002.ref\n");
          yield* fs.rename(headTablesLock, headTablesList);
          yield* Deferred.await(switched);

          // Linked-worktree soft resets without a HEAD reflog (core.logAllRefUpdates=false before
          // worktree creation) only rewrite commondir/reftable/tables.list.
          state.currentLocalStatus = dirty;
          const commonTablesLock = path.join(commonReftableDir, "tables.list.lock");
          yield* fs.writeFileString(
            commonTablesLock,
            "0x000000000001-0x000000000003-00000003.ref\n",
          );
          yield* fs.rename(commonTablesLock, commonTablesList);
          yield* Deferred.await(restored);
        }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a terminal checkout updates the branch before pending detailed status completes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gitDir = yield* fs.makeTempDirectoryScoped({ prefix: "vcs-head-watch-" });
      const headPath = path.join(gitDir, "HEAD");
      yield* fs.writeFileString(headPath, "ref: refs/heads/main\n");
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: { ...baseLocalStatus, refName: "main" },
        currentRemoteStatus: null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        headPath,
      };

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const branches = yield* Stream.toPull(broadcaster.streamBranchStatus({ cwd: "/repo" }));
        yield* branches;
        const details = yield* Stream.toPull(
          broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
        );
        yield* details;

        const resume = yield* Deferred.make<void>();
        state.beforeLocalStatus = Deferred.await(resume);
        state.currentLocalStatus = { ...baseLocalStatus, refName: "repro" };
        const lockPath = path.join(gitDir, "HEAD.lock");
        yield* fs.writeFileString(lockPath, "ref: refs/heads/repro\n");
        yield* fs.rename(lockPath, headPath);

        assert.deepEqual(yield* branches, [{ refName: "repro", isRepo: true }]);
        state.currentLocalStatus = { ...baseLocalStatus, refName: "second" };
        yield* fs.writeFileString(lockPath, "ref: refs/heads/second\n");
        yield* fs.rename(lockPath, headPath);
        assert.deepEqual(yield* branches, [{ refName: "second", isRepo: true }]);
        yield* Deferred.succeed(resume, undefined);
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a checkout read that fails while index.lock is held retries until it succeeds", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const headPath = "/repo/.git/HEAD";
      const failed = yield* Deferred.make<void>();
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: { ...baseLocalStatus, isDefaultRef: true, refName: "main" },
        currentRemoteStatus: null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        headPath,
        fileSystem: FileSystem.makeNoop({
          realPath: (target) => Effect.succeed(target),
          exists: () => Effect.succeed(true),
          watch: (_target, options) =>
            Stream.fromQueue(events).pipe(Stream.onStart(Effect.sync(() => options?.onReady?.()))),
        }),
        failLocalStatus: false,
        onLocalStatusFailure: Deferred.succeed(failed, undefined).pipe(Effect.asVoid),
      };

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const subscribed = yield* Deferred.make<void>();
        const checkedOut = yield* Deferred.make<void>();
        let clientState: VcsStatusResult | null = null;
        yield* Stream.runForEach(
          broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
          (event) =>
            Effect.gen(function* () {
              clientState = applyGitStatusStreamEvent(clientState, event);
              yield* Deferred.succeed(subscribed, undefined);
              if (clientState.refName === "repro") yield* Deferred.succeed(checkedOut, undefined);
            }),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(subscribed);

        // A terminal commit holds index.lock across the checkout, so the HEAD event's read fails.
        state.failLocalStatus = true;
        state.currentLocalStatus = { ...baseLocalStatus, isDefaultRef: false, refName: "repro" };
        yield* Queue.offer(events, { _tag: "Update", path: "HEAD" });
        yield* Deferred.await(failed);

        // Removing index.lock moves no HEAD, and no remote poll runs for this subscriber.
        state.failLocalStatus = false;
        // A subscriber joining before the retry must not get the cached pre-checkout branch.
        const joined = yield* broadcaster
          .streamStatus({ cwd: "/repo", includeRemote: false })
          .pipe(Stream.take(1), Stream.runCollect);
        assert.strictEqual(joined[0]?._tag === "snapshot" && joined[0].local.refName, "repro");
        const failedCalls = state.localStatusCalls;
        yield* TestClock.adjust(Duration.seconds(30));
        yield* Deferred.await(checkedOut);
        assert.strictEqual(state.localStatusCalls, failedCalls + 1);
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }),
  );

  it.effect("a branch read that a checkout overtakes does not confirm the old branch", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const failures = yield* Queue.unbounded<void>();
      const readStarted = yield* Deferred.make<void>();
      const releaseRead = yield* Deferred.make<void>();
      let gateNextRead = false;
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: { ...baseLocalStatus, isDefaultRef: true, refName: "main" },
        currentRemoteStatus: null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        headPath: "/repo/.git/HEAD",
        fileSystem: FileSystem.makeNoop({
          realPath: (target) => Effect.succeed(target),
          exists: () => Effect.succeed(true),
          watch: (_target, options) =>
            Stream.fromQueue(events).pipe(Stream.onStart(Effect.sync(() => options?.onReady?.()))),
        }),
        failLocalStatus: false,
        onLocalStatusFailure: Queue.offer(failures, undefined).pipe(Effect.asVoid),
        branchRead: () => {
          const refName = state.currentLocalStatus.refName;
          if (!gateNextRead) return Effect.succeed(refName);
          gateNextRead = false;
          return Deferred.succeed(readStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseRead)),
            Effect.as(refName),
          );
        },
      };
      const snapshotBranch = (broadcaster: VcsStatusBroadcaster.VcsStatusBroadcaster["Service"]) =>
        broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.map(([event]) => (event?._tag === "snapshot" ? event.local.refName : null)),
        );

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const subscribed = yield* Deferred.make<void>();
        yield* Stream.runForEach(
          broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
          () => Deferred.succeed(subscribed, undefined),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(subscribed);
        const sawRepro = yield* Deferred.make<void>();
        yield* broadcaster.streamBranchChanges.pipe(
          Stream.runForEach((change) =>
            change.refName === "repro" ? Deferred.succeed(sawRepro, undefined) : Effect.void,
          ),
          Effect.forkScoped({ startImmediately: true }),
        );

        // index.lock is held, so every reconcile read fails and the cache keeps "main".
        state.failLocalStatus = true;
        yield* Queue.offer(events, { _tag: "Update", path: "HEAD" });
        yield* Queue.take(failures);

        // A joining subscriber's branch read starts on "main"; the checkout lands before it ends.
        gateNextRead = true;
        const overtaken = yield* snapshotBranch(broadcaster).pipe(Effect.forkScoped);
        yield* Deferred.await(readStarted);
        state.currentLocalStatus = { ...baseLocalStatus, isDefaultRef: false, refName: "repro" };
        yield* Queue.offer(events, { _tag: "Update", path: "HEAD" });
        yield* Deferred.await(sawRepro);
        yield* Deferred.succeed(releaseRead, undefined);
        yield* Fiber.join(overtaken);

        // The reconcile retry is still backing off, so only a fresh branch check finds "repro".
        state.failLocalStatus = false;
        assert.strictEqual(yield* snapshotBranch(broadcaster), "repro");
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }),
  );

  it.effect("a HEAD change while a checkout publish backs off unconfirms the branch", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const failedRead = yield* Deferred.make<void>();
      let failBranchRead = false;
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: { ...baseLocalStatus, isDefaultRef: true, refName: "main" },
        currentRemoteStatus: null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        headPath: "/repo/.git/HEAD",
        fileSystem: FileSystem.makeNoop({
          realPath: (target) => Effect.succeed(target),
          exists: () => Effect.succeed(true),
          // One event per pull: the next pull starts only after the last event passed the
          // invalidation and reached the first buffer.
          watch: (_target, options) =>
            Stream.fromEffectRepeat(
              Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
            ).pipe(Stream.onStart(Effect.sync(() => options?.onReady?.()))),
        }),
        branchRead: () =>
          failBranchRead
            ? Deferred.succeed(failedRead, undefined).pipe(
                Effect.andThen(
                  Effect.fail(
                    new GitCommandError({
                      operation: "VcsStatusBroadcaster.test",
                      command: "git symbolic-ref",
                      cwd: "/repo",
                      detail: "HEAD is being rewritten",
                    }),
                  ),
                ),
              )
            : Effect.sync(() => state.currentLocalStatus.refName),
      };
      const snapshotBranch = (broadcaster: VcsStatusBroadcaster.VcsStatusBroadcaster["Service"]) =>
        broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.map(([event]) => (event?._tag === "snapshot" ? event.local.refName : null)),
        );
      const checkout = (refName: string) =>
        Effect.gen(function* () {
          state.currentLocalStatus = { ...baseLocalStatus, isDefaultRef: false, refName };
          yield* Queue.offer(events, { _tag: "Update", path: "HEAD" });
          yield* Queue.take(pulls);
        });

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const subscribed = yield* Deferred.make<void>();
        yield* Stream.runForEach(
          broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
          () => Deferred.succeed(subscribed, undefined),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(subscribed);
        yield* Queue.take(pulls);

        // The checkout's own HEAD read fails, so its publish backs off on the test clock.
        failBranchRead = true;
        yield* checkout("one");
        yield* Deferred.await(failedRead);
        failBranchRead = false;
        assert.strictEqual(yield* snapshotBranch(broadcaster), "one");

        // The next checkout waits behind that retry, yet a joining subscriber must not get "one".
        yield* checkout("two");
        assert.strictEqual(yield* snapshotBranch(broadcaster), "two");
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }),
  );

  it.effect("a checkout during a commit's pull request lookup ends with the new branch's PR", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: { ...baseLocalStatus, hasWorkingTreeChanges: true },
        currentRemoteStatus: remoteStatusWithPr,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        headPath: "/repo/.git/HEAD",
        fileSystem: FileSystem.makeNoop({
          realPath: (target) => Effect.succeed(target),
          exists: () => Effect.succeed(true),
          watch: (_target, options) =>
            Stream.fromQueue(events).pipe(Stream.onStart(Effect.sync(() => options?.onReady?.()))),
        }),
      };
      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        yield* broadcaster.getStatus({ cwd: "/repo" });
        const updates = yield* Queue.unbounded<VcsStatusStreamEvent>();
        yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
          Stream.runForEach((event) => Queue.offer(updates, event)),
          Effect.forkScoped,
        );
        const seen: Array<VcsStatusResult> = [];
        const waitFor = Effect.fnUntraced(function* (ready: (status: VcsStatusResult) => boolean) {
          while (true) {
            const event = yield* Queue.take(updates);
            const status = applyGitStatusStreamEvent(seen.at(-1) ?? null, event);
            seen.push(status);
            if (ready(status)) return status;
          }
        });
        yield* waitFor((status) => status.pr !== null);

        const lookupStarted = yield* Deferred.make<void>();
        const finishLookup = yield* Deferred.make<void>();
        state.beforeRemoteStatus = Deferred.succeed(lookupStarted, undefined).pipe(
          Effect.andThen(Deferred.await(finishLookup)),
        );
        state.currentLocalStatus = baseLocalStatus;
        state.currentRemoteStatus = { ...remoteStatusWithPr, aheadCount: 1 };
        yield* Queue.offer(events, { _tag: "Update", path: "index" });
        const committed = yield* waitFor((status) => status.aheadCount === 1);
        assert.isFalse(committed.hasWorkingTreeChanges);
        assert.deepStrictEqual(committed.pr, remoteStatusWithPr.pr);
        yield* Deferred.await(lookupStarted);

        const nextPr = { ...remoteStatusWithPr.pr!, number: 2979 };
        state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/next" };
        state.currentRemoteStatus = { ...remoteStatusWithPr, pr: nextPr };
        yield* Queue.offer(events, { _tag: "Update", path: "HEAD" });
        yield* waitFor((status) => status.refName === "feature/next");
        yield* Deferred.succeed(finishLookup, undefined);
        yield* waitFor((status) => status.pr?.number === nextPr.number);

        assert.isFalse(
          seen.some(
            ({ refName, pr }) =>
              pr !== null && (pr.number === nextPr.number) !== (refName === "feature/next"),
          ),
          "a branch was shown with another branch's PR",
        );
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }),
  );

  it.effect("subscribers share one HEAD watch and branch check until the last leaves", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gitDir = yield* fs.makeTempDirectoryScoped({ prefix: "vcs-head-watch-" });
      const headPath = path.join(gitDir, "HEAD");
      yield* fs.writeFileString(headPath, "ref: refs/heads/main\n");
      let branchReads = 0;
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: baseRemoteStatus,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        headPath,
        headPathCalls: 0,
        branchRead: () =>
          Effect.sync(() => {
            branchReads += 1;
            return baseLocalStatus.refName;
          }),
      };

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const subscribe = Effect.gen(function* () {
          const received = yield* Deferred.make<void>();
          const fiber = yield* Stream.runForEach(
            broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
            () => Deferred.succeed(received, undefined),
          ).pipe(Effect.forkScoped);
          yield* Deferred.await(received);
          return fiber;
        });

        const first = yield* subscribe;
        const second = yield* subscribe;
        assert.strictEqual(state.headPathCalls, 1);
        // The live watch reports any checkout, so the cached branch needs no re-check.
        assert.strictEqual(branchReads, 0);

        yield* Fiber.interrupt(first);
        yield* Fiber.interrupt(second);
        const localCalls = state.localStatusCalls;
        yield* subscribe;
        yield* subscribe;
        assert.strictEqual(state.headPathCalls, 2);
        // Nothing watched the index in between, so the first subscriber reads status again.
        assert.strictEqual(state.localStatusCalls, localCalls + 1);
        assert.strictEqual(branchReads, 0);
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a HEAD watch that ended restarts for the next subscriber and keeps earlier ones", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gitDir = yield* fs.makeTempDirectoryScoped({ prefix: "vcs-head-watch-" });
      const headPath = path.join(gitDir, "HEAD");
      yield* fs.writeFileString(headPath, "ref: refs/heads/main\n");
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: { ...baseLocalStatus, isDefaultRef: true, refName: "main" },
        currentRemoteStatus: null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        headPathCalls: 0,
      };

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const subscribe = Effect.gen(function* () {
          const subscribed = yield* Deferred.make<void>();
          const refs = new Map<string, Deferred.Deferred<void>>();
          const sawRef = (refName: string) => {
            const existing = refs.get(refName);
            if (existing) return existing;
            const created = Deferred.makeUnsafe<void>();
            refs.set(refName, created);
            return created;
          };
          let clientState: VcsStatusResult | null = null;
          const fiber = yield* Stream.runForEach(
            broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
            (event) =>
              Effect.gen(function* () {
                clientState = applyGitStatusStreamEvent(clientState, event);
                yield* Deferred.succeed(subscribed, undefined);
                yield* Deferred.succeed(sawRef(clientState.refName ?? ""), undefined);
              }),
          ).pipe(Effect.forkScoped);
          yield* Deferred.await(subscribed);
          return { fiber, sawRef };
        });
        const checkout = (refName: string) =>
          Effect.gen(function* () {
            state.currentLocalStatus = { ...baseLocalStatus, isDefaultRef: false, refName };
            const lockPath = path.join(gitDir, "HEAD.lock");
            yield* fs.writeFileString(lockPath, `ref: refs/heads/${refName}\n`);
            yield* fs.rename(lockPath, headPath);
          });

        // The repository has no HEAD yet, so the first watch ends at once.
        const first = yield* subscribe;
        state.headPath = headPath;
        const second = yield* subscribe;
        assert.strictEqual(state.headPathCalls, 2);

        yield* checkout("one");
        yield* Deferred.await(first.sawRef("one"));
        yield* Deferred.await(second.sawRef("one"));

        // The replacement belongs to both subscribers, so the second leaving keeps it.
        yield* Fiber.interrupt(second.fiber);
        yield* checkout("two");
        yield* Deferred.await(first.sawRef("two"));
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a HEAD watch ends when its git directory is removed", () =>
    Effect.gen(function* () {
      const gitDir = "/repo/.git/worktrees/feature";
      const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const closed = yield* Deferred.make<void>();
      let gitDirExists = true;
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: { ...baseLocalStatus, refName: "main" },
        currentRemoteStatus: null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        headPath: `${gitDir}/HEAD`,
        fileSystem: FileSystem.makeNoop({
          realPath: (target) => Effect.succeed(target),
          exists: (target) => Effect.succeed(target !== gitDir || gitDirExists),
          watch: (_target, options) =>
            Stream.fromQueue(events).pipe(
              Stream.onStart(Effect.sync(() => options?.onReady?.())),
              Stream.ensuring(Deferred.succeed(closed, undefined)),
            ),
        }),
      };

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const branches = yield* Stream.toPull(broadcaster.streamBranchStatus({ cwd: "/repo" }));
        assert.deepEqual(yield* branches, [{ refName: "main", isRepo: true }]);

        // Every checkout removes HEAD.lock, which leaves the watch running.
        state.currentLocalStatus = { ...baseLocalStatus, refName: "other" };
        yield* Queue.offer(events, { _tag: "Remove", path: "HEAD.lock" });
        yield* Queue.offer(events, { _tag: "Update", path: "HEAD" });
        assert.deepEqual(yield* branches, [{ refName: "other", isRepo: true }]);

        // `git worktree remove` deletes the watched directory; Windows keeps reporting it.
        gitDirExists = false;
        yield* Queue.offer(events, { _tag: "Remove", path: gitDir });
        yield* Deferred.await(closed);
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }),
  );

  const fakeDirectoryInfo: FileSystem.File.Info = {
    type: "Directory",
    mtime: Option.none(),
    atime: Option.none(),
    birthtime: Option.none(),
    dev: 0n,
    ino: Option.none(),
    mode: 0o755,
    nlink: Option.none(),
    uid: Option.none(),
    gid: Option.none(),
    rdev: Option.none(),
    size: ByteSize.bytes(0),
    blksize: Option.none(),
    blocks: Option.none(),
  };

  it.effect(
    "a reftable HEAD watch filters non-update events, survives reftable removal, and closes all watches when gitDir is removed",
    () =>
      Effect.gen(function* () {
        const commonDir = "/repo/.git";
        const gitDir = `${commonDir}/worktrees/feature`;
        const headReftableDir = `${gitDir}/reftable`;
        const commonReftableDir = `${commonDir}/reftable`;
        const headEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
        const headReftableEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
        const headReftablePulls = yield* Queue.unbounded<void>();
        const commonReftableEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
        const headClosed = yield* Deferred.make<void>();
        const headReftableClosed = yield* Deferred.make<void>();
        const commonReftableClosed = yield* Deferred.make<void>();
        let gitDirExists = true;
        let headReftableExists = true;
        let branchReads = 0;
        const state: Parameters<typeof layerTestFor>[0] = {
          currentLocalStatus: { ...baseLocalStatus, refName: "main" },
          currentRemoteStatus: null,
          localStatusCalls: 0,
          remoteStatusCalls: 0,
          localInvalidationCalls: 0,
          remoteInvalidationCalls: 0,
          headPath: `${gitDir}/HEAD`,
          branchRead: () =>
            Effect.sync(() => {
              branchReads += 1;
              return state.currentLocalStatus.refName;
            }),
          fileSystem: FileSystem.makeNoop({
            realPath: (target) => Effect.succeed(target),
            exists: (target) =>
              Effect.succeed(
                target === gitDir
                  ? gitDirExists
                  : target === headReftableDir
                    ? headReftableExists
                    : true,
              ),
            readFileString: (target) =>
              target === `${gitDir}/commondir`
                ? Effect.succeed("../..\n")
                : Effect.fail(
                    PlatformError.systemError({
                      _tag: "NotFound",
                      module: "FileSystem",
                      method: "readFileString",
                    }),
                  ),
            stat: (target) =>
              target === headReftableDir || target === commonReftableDir
                ? Effect.succeed(fakeDirectoryInfo)
                : Effect.fail(
                    PlatformError.systemError({
                      _tag: "NotFound",
                      module: "FileSystem",
                      method: "stat",
                    }),
                  ),
            watch: (target, options) => {
              if (target === headReftableDir) {
                return Stream.fromEffectRepeat(
                  Queue.offer(headReftablePulls, undefined).pipe(
                    Effect.andThen(Queue.take(headReftableEvents)),
                  ),
                ).pipe(
                  Stream.onStart(Effect.sync(() => options?.onReady?.())),
                  Stream.ensuring(Deferred.succeed(headReftableClosed, undefined)),
                );
              }
              const queue = target === commonReftableDir ? commonReftableEvents : headEvents;
              const closed = target === commonReftableDir ? commonReftableClosed : headClosed;
              return Stream.fromQueue(queue).pipe(
                Stream.onStart(Effect.sync(() => options?.onReady?.())),
                Stream.ensuring(Deferred.succeed(closed, undefined)),
              );
            },
          }),
        };

        yield* Effect.gen(function* () {
          const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
          const branches = yield* Stream.toPull(broadcaster.streamBranchStatus({ cwd: "/repo" }));
          assert.deepEqual(yield* branches, [{ refName: "main", isRepo: true }]);
          assert.strictEqual(branchReads, 1);

          // Drain ignored events before mutating the branch so a broken filter cannot hide behind coalescing.
          yield* Queue.take(headReftablePulls);
          yield* Queue.offer(headReftableEvents, { _tag: "Update", path: "tables.list.lock" });
          yield* Queue.take(headReftablePulls);
          yield* Queue.offer(headReftableEvents, { _tag: "Remove", path: "tables.list" });
          yield* Queue.take(headReftablePulls);
          assert.strictEqual(branchReads, 1);

          state.currentLocalStatus = { ...baseLocalStatus, refName: "topic" };
          yield* Queue.offer(headReftableEvents, { _tag: "Update", path: "tables.list" });
          assert.deepEqual(yield* branches, [{ refName: "topic", isRepo: true }]);
          assert.strictEqual(branchReads, 2);

          // Removing reftable/ alone (e.g. migration to files) keeps the HEAD/index watch alive.
          headReftableExists = false;
          yield* Queue.offer(headReftableEvents, { _tag: "Remove", path: headReftableDir });
          yield* Deferred.await(headReftableClosed);
          state.currentLocalStatus = { ...baseLocalStatus, refName: "migrated" };
          yield* Queue.offer(headEvents, { _tag: "Update", path: "HEAD" });
          assert.deepEqual(yield* branches, [{ refName: "migrated", isRepo: true }]);

          // Removing the worktree gitDir closes both head and shared commondir/reftable watches.
          gitDirExists = false;
          yield* Queue.offer(headEvents, { _tag: "Remove", path: gitDir });
          yield* Deferred.await(headClosed);
          yield* Deferred.await(commonReftableClosed);
        }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
      }),
  );

  it.effect("a reftable watch failure between stat and watch keeps HEAD tracking alive", () =>
    Effect.gen(function* () {
      const commonDir = "/repo/.git";
      const gitDir = `${commonDir}/worktrees/feature`;
      const headReftableDir = `${gitDir}/reftable`;
      const commonReftableDir = `${commonDir}/reftable`;
      const headEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: { ...baseLocalStatus, refName: "main" },
        currentRemoteStatus: null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        headPath: `${gitDir}/HEAD`,
        fileSystem: FileSystem.makeNoop({
          realPath: (target) => Effect.succeed(target),
          exists: () => Effect.succeed(true),
          readFileString: (target) =>
            target === `${gitDir}/commondir`
              ? Effect.succeed("../..\n")
              : Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "readFileString",
                  }),
                ),
          stat: (target) =>
            target === headReftableDir || target === commonReftableDir
              ? Effect.succeed(fakeDirectoryInfo)
              : Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "stat",
                  }),
                ),
          watch: (target, options) => {
            if (target === headReftableDir) {
              return Stream.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "watch",
                }),
              );
            }
            if (target === commonReftableDir) {
              return Stream.die(new Error("ENOENT: reftable removed before fs.watch"));
            }
            return Stream.fromQueue(headEvents).pipe(
              Stream.onStart(Effect.sync(() => options?.onReady?.())),
            );
          },
        }),
      };

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const branches = yield* Stream.toPull(broadcaster.streamBranchStatus({ cwd: "/repo" }));
        assert.deepEqual(yield* branches, [{ refName: "main", isRepo: true }]);

        // Both optional reftable watches failed at startup; HEAD tracking still works.
        state.currentLocalStatus = { ...baseLocalStatus, refName: "after-failure" };
        yield* Queue.offer(headEvents, { _tag: "Update", path: "HEAD" });
        assert.deepEqual(yield* branches, [{ refName: "after-failure", isRepo: true }]);
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }),
  );

  it.effect("a HEAD watch closes when its git directory is removed during a branch refresh", () =>
    Effect.gen(function* () {
      const gitDir = "/repo/.git/worktrees/feature";
      const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const closed = yield* Deferred.make<void>();
      const refreshEntered = yield* Deferred.make<void>();
      const refreshGate = yield* Deferred.make<void>();
      const sawRemoved = yield* Deferred.make<void>();
      let gitDirExists = true;
      let blockBranchReads = false;
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: { ...baseLocalStatus, refName: "main" },
        currentRemoteStatus: null,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        headPath: `${gitDir}/HEAD`,
        branchRead: () =>
          blockBranchReads
            ? Deferred.succeed(refreshEntered, undefined).pipe(
                Effect.andThen(Deferred.await(refreshGate)),
                Effect.as(null),
              )
            : Effect.succeed("main"),
        fileSystem: FileSystem.makeNoop({
          realPath: (target) => Effect.succeed(target),
          exists: (target) =>
            target === gitDir && !gitDirExists
              ? Deferred.succeed(sawRemoved, undefined).pipe(Effect.as(false))
              : Effect.succeed(true),
          watch: (_target, options) =>
            Stream.fromQueue(events).pipe(
              Stream.onStart(Effect.sync(() => options?.onReady?.())),
              Stream.ensuring(Deferred.succeed(closed, undefined)),
            ),
        }),
      };

      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const branches = yield* Stream.toPull(broadcaster.streamBranchStatus({ cwd: "/repo" }));
        assert.deepEqual(yield* branches, [{ refName: "main", isRepo: true }]);

        // `git worktree remove` deletes index first, starting a branch refresh that is still reading.
        blockBranchReads = true;
        yield* Queue.offer(events, { _tag: "Remove", path: "index" });
        yield* Deferred.await(refreshEntered);

        // The directory goes while that refresh is in flight; Windows keeps reporting it until closed.
        gitDirExists = false;
        yield* Queue.offer(events, { _tag: "Remove", path: gitDir });
        yield* Deferred.await(sawRemoved);
        for (let i = 0; i < 100; i++) yield* Effect.yieldNow;
        const closedBeforeRefreshFinished = yield* Deferred.isDone(closed);
        yield* Deferred.succeed(refreshGate, undefined);
        assert.isTrue(closedBeforeRefreshFinished);
      }).pipe(Effect.provide(layerTestFor(state)), Effect.scoped);
    }),
  );

  it.effect("releases remote demand while passive observers remain", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };
    let remoteInterruptedDeferred: Deferred.Deferred<void, never> | null = null;
    let remoteStartedDeferred: Deferred.Deferred<void, never> | null = null;
    const layerTest = VcsStatusBroadcaster.layer.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(layerBackgroundPolicy(() => true)),
      Layer.provide(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          localStatus: () =>
            Effect.sync(() => {
              state.localStatusCalls += 1;
              return state.currentLocalStatus;
            }),
          currentBranch: () => Effect.succeed(state.currentLocalStatus.refName),
          readStatusPoll: () => Effect.succeed(null),
          remoteStatus: () =>
            Effect.sync(() => {
              state.remoteStatusCalls += 1;
            }).pipe(
              Effect.andThen(
                remoteStartedDeferred
                  ? Deferred.succeed(remoteStartedDeferred, undefined).pipe(Effect.ignore)
                  : Effect.void,
              ),
              Effect.andThen(Effect.never as Effect.Effect<VcsStatusRemoteResult | null, never>),
              Effect.onInterrupt(() =>
                remoteInterruptedDeferred
                  ? Deferred.succeed(remoteInterruptedDeferred, undefined).pipe(Effect.ignore)
                  : Effect.void,
              ),
            ),
          invalidateLocalStatus: () =>
            Effect.sync(() => {
              state.localInvalidationCalls += 1;
            }),
          invalidateRemoteStatus: () =>
            Effect.sync(() => {
              state.remoteInvalidationCalls += 1;
            }),
        } satisfies Partial<GitWorkflowService.GitWorkflowService["Service"]>),
      ),
    );

    return Effect.gen(function* () {
      const remoteInterrupted = yield* Deferred.make<void>();
      const remoteStarted = yield* Deferred.make<void>();
      remoteInterruptedDeferred = remoteInterrupted;
      remoteStartedDeferred = remoteStarted;

      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const firstSnapshot = yield* Deferred.make<VcsStatusStreamEvent>();
      const secondSnapshot = yield* Deferred.make<VcsStatusStreamEvent>();
      const firstScope = yield* Scope.make();
      const secondScope = yield* Scope.make();
      const passiveSnapshot = yield* Deferred.make<VcsStatusStreamEvent>();
      yield* Stream.runForEach(
        broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
        (event) =>
          event._tag === "snapshot"
            ? Deferred.succeed(passiveSnapshot, event).pipe(Effect.ignore)
            : Effect.void,
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(passiveSnapshot);
      assert.equal(state.remoteStatusCalls, 0);
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) =>
        event._tag === "snapshot"
          ? Deferred.succeed(firstSnapshot, event).pipe(Effect.ignore)
          : Effect.void,
      ).pipe(Effect.forkIn(firstScope));
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) =>
        event._tag === "snapshot"
          ? Deferred.succeed(secondSnapshot, event).pipe(Effect.ignore)
          : Effect.void,
      ).pipe(Effect.forkIn(secondScope));

      yield* Deferred.await(firstSnapshot);
      yield* Deferred.await(secondSnapshot);
      yield* Deferred.await(remoteStarted);

      assert.equal(state.remoteStatusCalls, 1);

      yield* Scope.close(firstScope, Exit.void);
      assert.isTrue(Option.isNone(yield* Deferred.poll(remoteInterrupted)));

      yield* Scope.close(secondScope, Exit.void).pipe(Effect.forkScoped);
      yield* Deferred.await(remoteInterrupted);
      assert.isTrue(Option.isSome(yield* Deferred.poll(remoteInterrupted)));
    }).pipe(Effect.provide(layerTest));
  });

  it.effect("refreshes requested during a refresh share one follow-up refresh", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const fetchStarted = yield* Deferred.make<void>();
      const finishFetch = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.succeed(fetchStarted, undefined).pipe(
        Effect.andThen(Deferred.await(finishFetch)),
      );
      const first = yield* broadcaster.refreshStatus("/repo").pipe(Effect.forkScoped);
      yield* Deferred.await(fetchStarted);
      // Every read after the first sees a PR, so a caller that reused the
      // first refresh would get a status from before its own request.
      state.beforeRemoteStatus = Effect.sync(() => {
        state.currentRemoteStatus = remoteStatusWithPr;
      });
      const later = yield* Effect.all(
        [broadcaster.refreshStatus("/repo"), broadcaster.refreshStatus("/repo")],
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.succeed(finishFetch, undefined);

      assert.isNull((yield* Fiber.join(first)).pr);
      const [second, third] = yield* Fiber.join(later);
      assert.deepStrictEqual(second.pr, remoteStatusWithPr.pr);
      assert.deepStrictEqual(third.pr, remoteStatusWithPr.pr);
      assert.equal(state.remoteStatusCalls, 2);

      yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.remoteStatusCalls, 3);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("a failed refresh releases interrupted waiters and runs the shared follow-up", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.andThen(
          Effect.fail(
            new GitManagerError({
              operation: "VcsStatusBroadcaster.test",
              cwd: "/repo",
              detail: "remote status failed",
            }),
          ),
        ),
      );
      const first = yield* broadcaster.refreshStatus("/repo").pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(started);
      const interrupted = yield* broadcaster
        .refreshStatus("/repo")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const remaining = yield* broadcaster
        .refreshStatus("/repo")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Fiber.interrupt(interrupted);
      state.beforeRemoteStatus = Effect.void;
      yield* Deferred.succeed(release, undefined);
      assert.isTrue(Exit.isFailure(yield* Fiber.join(first)));
      assert.deepStrictEqual((yield* Fiber.join(remaining)).pr, remoteStatusWithPr.pr);
      assert.equal(state.remoteStatusCalls, 1);
      yield* broadcaster.refreshStatus("/repo");
      assert.equal(state.remoteStatusCalls, 2);
    }).pipe(Effect.provide(layerTestFor(state)));
  });
});

NodeV8.setFlagsFromString("--expose-gc");
const collectGarbage = NodeVM.runInNewContext("gc") as () => void;
// WeakRefs created in a job keep their targets alive until it ends.
const eventLoopTurn = Effect.promise(
  // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a zero-delay macrotask boundary that ends the job holding the WeakRef targets, not a wait for time
  () => new Promise<void>((resolve) => setImmediate(resolve)),
);

const newState = (): Parameters<typeof layerTestFor>[0] => ({
  fileSystem: FileSystem.makeNoop({ realPath: (cwd) => Effect.succeed(cwd) }),
  currentLocalStatus: baseLocalStatus,
  currentRemoteStatus: null,
  localStatusCalls: 0,
  remoteStatusCalls: 0,
  localInvalidationCalls: 0,
  remoteInvalidationCalls: 0,
});
it.effect("detail join during invalidation must get fresh totals", () => {
  const state = newState();
  return Effect.gen(function* () {
    const b = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const oldScope = yield* Scope.make();
    const old = yield* Stream.toPull(b.streamStatus({ cwd: "/repo", includeRemote: false })).pipe(
      Scope.provide(oldScope),
    );
    yield* old;
    yield* Scope.close(oldScope, Exit.void);
    state.currentLocalStatus = {
      ...baseLocalStatus,
      workingTree: { files: [], insertions: 42, deletions: 0 },
    };
    const entered = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    state.beforeInvalidate = Deferred.succeed(entered, undefined).pipe(
      Effect.andThen(Deferred.await(resume)),
    );
    const refresh = yield* b.refreshBranchStatus({ cwd: "/repo" }).pipe(Effect.forkScoped);
    yield* Deferred.await(entered);
    const snapshotFiber = yield* Stream.runHead(
      b.streamStatus({ cwd: "/repo", includeRemote: false }),
    ).pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.succeed(resume, undefined);
    yield* Fiber.join(refresh);
    assert.deepEqual(
      yield* Fiber.join(snapshotFiber),
      Option.some({ _tag: "snapshot" as const, local: state.currentLocalStatus, remote: null }),
    );
  }).pipe(Effect.provide(layerTestFor(state)));
});
it.effect("serializes branch reads with detailed refresh publication", () => {
  const state = newState();
  return Effect.gen(function* () {
    const b = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const entered = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    state.branchRead = () =>
      Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
        Effect.as("old"),
      );
    const older = yield* b.refreshBranchStatus({ cwd: "/repo" }).pipe(Effect.forkScoped);
    yield* Deferred.await(entered);
    state.currentLocalStatus = { ...baseLocalStatus, refName: "new" };
    const newer = yield* b
      .refreshLocalStatus("/repo")
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.succeed(resume, undefined);
    yield* Fiber.join(older);
    yield* Fiber.join(newer);
    state.branchRead = () => Effect.succeed("new");
    const result = yield* b
      .streamStatus({ cwd: "/repo", includeRemote: false })
      .pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
    assert.equal(result._tag === "snapshot" && result.local.refName, "new");
    // The refresh and the first subscriber's own read.
    assert.equal(state.localStatusCalls, 2);
  }).pipe(Effect.provide(layerTestFor(state)));
});

it.effect("publishes overlapping branch reads in checkout order", () => {
  const state = newState();
  return Effect.gen(function* () {
    const b = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const branches = yield* Stream.toPull(b.streamBranchStatus({ cwd: "/repo" }));
    yield* branches;
    const entered = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    let reads = 0;
    state.branchRead = () =>
      ++reads === 1
        ? Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.as("old"),
          )
        : Effect.succeed("new");
    const older = yield* b.refreshBranchStatus({ cwd: "/repo" }).pipe(Effect.forkScoped);
    yield* Deferred.await(entered);
    const newer = yield* b
      .refreshBranchStatus({ cwd: "/repo" })
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.succeed(resume, undefined);
    yield* Fiber.join(older);
    yield* Fiber.join(newer);
    assert.deepEqual(yield* branches, [
      { refName: "old", isRepo: true },
      { refName: "new", isRepo: true },
    ]);
  }).pipe(Effect.provide(layerTestFor(state)));
});
it.effect("does not replay older queued branches after a new subscriber snapshot", () => {
  const state = newState();
  return Effect.gen(function* () {
    const b = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const entered = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const values = yield* Queue.unbounded<VcsBranchStatus>();
    let reads = 0;
    state.branchRead = () =>
      ++reads === 1
        ? Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.as("old"),
          )
        : Effect.succeed("new");
    const older = yield* b.refreshBranchStatus({ cwd: "/repo" }).pipe(Effect.forkScoped);
    yield* Deferred.await(entered);
    const subscriber = yield* b.streamBranchStatus({ cwd: "/repo" }).pipe(
      Stream.tap((value) => Queue.offer(values, value)),
      Stream.take(2),
      Stream.runDrain,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Deferred.succeed(resume, undefined);
    yield* Fiber.join(older);
    assert.deepEqual(yield* Queue.take(values), { refName: "new", isRepo: true });
    state.branchRead = () => Effect.succeed("latest");
    yield* b.refreshBranchStatus({ cwd: "/repo" });
    assert.deepEqual(yield* Queue.take(values), { refName: "latest", isRepo: true });
    yield* Fiber.join(subscriber);
  }).pipe(Effect.provide(layerTestFor(state)));
});

it.effect(
  "a branch subscriber blocked on its snapshot does not keep the branches it missed",
  () => {
    const state = newState();
    return Effect.gen(function* () {
      const b = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const snapshotSeen = yield* Deferred.make<void>();
      yield* b.streamBranchStatus({ cwd: "/repo" }).pipe(
        Stream.runForEach(() =>
          Deferred.succeed(snapshotSeen, undefined).pipe(Effect.andThen(Effect.never)),
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(snapshotSeen);
      yield* eventLoopTurn;
      collectGarbage();
      const heapBefore = NodeV8.getHeapStatistics().used_heap_size;

      const branchNameLength = 100_000;
      for (let index = 0; index < 200; index++) {
        const refName = `${index}-`.padEnd(branchNameLength, "x");
        state.branchRead = () => Effect.succeed(refName);
        yield* b.refreshBranchStatus({ cwd: "/repo" });
      }
      yield* eventLoopTurn;
      collectGarbage();

      // Holding every missed branch would keep 200 names; the backlog keeps at most 16 and the latest.
      const grown = NodeV8.getHeapStatistics().used_heap_size - heapBefore;
      assert.isBelow(grown, 50 * branchNameLength);
    }).pipe(Effect.provide(layerTestFor(state)));
  },
);

it.effect(
  "omits workingTree.files for opt-in subscribers while serving cached files to full subscribers",
  () => {
    const state = newState();
    state.currentLocalStatus = {
      ...baseLocalStatus,
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          { path: "a.ts", insertions: 3, deletions: 1 },
          { path: "b.ts", insertions: 2, deletions: 0 },
        ],
        insertions: 5,
        deletions: 1,
      },
    };
    return Effect.gen(function* () {
      const b = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const summaryPull = yield* Stream.toPull(
        b.streamStatus({ cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true }),
      );
      const secondSummaryPull = yield* Stream.toPull(
        b.streamStatus({ cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true }),
      );
      const [summarySnapshot] = yield* summaryPull;
      const [secondSummarySnapshot] = yield* secondSummaryPull;
      assert.equal(summarySnapshot?._tag, "snapshot");
      if (summarySnapshot?._tag !== "snapshot") return;
      assert.deepEqual(summarySnapshot.local.workingTree.files, []);
      assert.equal(summarySnapshot.local.workingTree.filesOmitted, true);
      assert.equal(summarySnapshot.local.workingTree.fileCount, 2);
      assert.equal(summarySnapshot.local.workingTree.insertions, 5);
      assert.equal(summarySnapshot.local.workingTree.deletions, 1);
      assert.equal(secondSummarySnapshot?._tag, "snapshot");
      if (secondSummarySnapshot?._tag === "snapshot") {
        assert.strictEqual(secondSummarySnapshot.local, summarySnapshot.local);
      }
      const initialDigest = summarySnapshot.local.workingTree.filesDigest;
      assert.isDefined(initialDigest);
      assert.equal(state.localStatusCalls, 1);

      const fullPull = yield* Stream.toPull(
        b.streamStatus({ cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: false }),
      );
      const [fullSnapshot] = yield* fullPull;
      assert.equal(fullSnapshot?._tag, "snapshot");
      if (fullSnapshot?._tag !== "snapshot") return;
      assert.deepEqual(
        fullSnapshot.local.workingTree.files,
        state.currentLocalStatus.workingTree.files,
      );
      assert.isUndefined(fullSnapshot.local.workingTree.filesOmitted);
      // Served from the shared broadcaster cache without spawning another git status read.
      assert.equal(state.localStatusCalls, 1);

      const legacySnapshot = yield* b
        .streamStatus({ cwd: "/repo", includeRemote: false })
        .pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
      assert.equal(legacySnapshot._tag, "snapshot");
      if (legacySnapshot._tag === "snapshot") {
        assert.deepEqual(
          legacySnapshot.local.workingTree.files,
          state.currentLocalStatus.workingTree.files,
        );
        assert.isUndefined(legacySnapshot.local.workingTree.filesOmitted);
      }
      assert.equal(state.localStatusCalls, 1);

      // Different file at identical totals must move filesDigest on localUpdated.
      state.currentLocalStatus = {
        ...baseLocalStatus,
        hasWorkingTreeChanges: true,
        workingTree: {
          files: [
            { path: "a.ts", insertions: 3, deletions: 1 },
            { path: "c.ts", insertions: 2, deletions: 0 },
          ],
          insertions: 5,
          deletions: 1,
        },
      };
      yield* b.refreshLocalStatus("/repo");

      const [summaryUpdate] = yield* summaryPull;
      const [secondSummaryUpdate] = yield* secondSummaryPull;
      assert.equal(summaryUpdate?._tag, "localUpdated");
      if (summaryUpdate?._tag === "localUpdated") {
        assert.deepEqual(summaryUpdate.local.workingTree.files, []);
        assert.equal(summaryUpdate.local.workingTree.filesOmitted, true);
        assert.equal(summaryUpdate.local.workingTree.fileCount, 2);
        assert.isDefined(summaryUpdate.local.workingTree.filesDigest);
        assert.notEqual(summaryUpdate.local.workingTree.filesDigest, initialDigest);
        assert.equal(secondSummaryUpdate?._tag, "localUpdated");
        if (secondSummaryUpdate?._tag === "localUpdated") {
          assert.strictEqual(secondSummaryUpdate.local, summaryUpdate.local);
        }
      }

      const [fullUpdate] = yield* fullPull;
      assert.equal(fullUpdate?._tag, "localUpdated");
      if (fullUpdate?._tag === "localUpdated") {
        assert.deepEqual(
          fullUpdate.local.workingTree.files,
          state.currentLocalStatus.workingTree.files,
        );
        assert.isUndefined(fullUpdate.local.workingTree.filesOmitted);
      }
    }).pipe(Effect.provide(layerTestFor(state)));
  },
);
