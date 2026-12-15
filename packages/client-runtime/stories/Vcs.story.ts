import {
  EnvironmentId,
  GitActionProgressEvent,
  GitCommandError,
  GitManagerError,
  GitPreparePullRequestThreadResult,
  GitRunStackedActionInput,
  ProjectId,
  ThreadId,
  VcsBranchStatus,
  VcsListRefsInput,
  VcsListRefsResult,
  VcsRefreshStatusResponse,
  VcsStatusStreamEvent,
  VcsStatusSubscriptionInput,
  WS_METHODS,
  type GitRunStackedActionInput as GitRunStackedActionInputType,
  type GitRunStackedActionResult,
  type VcsListRefsInput as VcsListRefsInputType,
  type VcsListRefsResult as VcsListRefsResultType,
  type VcsStatusLocalResult,
  type VcsStatusResult,
  type VcsStatusStreamEvent as VcsStatusStreamEventType,
  type VcsStatusSubscriptionInput as VcsStatusSubscriptionInputType,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { createGitEnvironmentAtoms } from "../src/state/git.ts";
import { runAtomCommand } from "../src/state/runtime.ts";
import { createVcsEnvironmentAtoms, makeCachedVcsRefsChanges } from "../src/state/vcs.ts";
import {
  createVcsActionManager,
  createVcsActionTransportId,
  EMPTY_VCS_ACTION_STATE,
} from "../src/state/vcsAction.ts";
import { invalidateVcsRefs, vcsRefsCacheStateAtom } from "../src/state/vcsRefInvalidation.ts";
import type { FakeHost, FakeHostOptions } from "../testkit/FakeHost.ts";
import type { InMemoryStorage } from "../testkit/FakePlatform.ts";
import * as Story from "../testkit/story/Story.ts";

const encodeVcsBranchStatus = Schema.encodeSync(VcsBranchStatus);
const encodeVcsStatusStreamEvent = Schema.encodeSync(VcsStatusStreamEvent);
const encodeVcsListRefsResult = Schema.encodeSync(VcsListRefsResult);
const encodeVcsRefreshStatusResponse = Schema.encodeSync(VcsRefreshStatusResponse);
const encodeGitCommandError = Schema.encodeSync(GitCommandError);
const encodeGitManagerError = Schema.encodeSync(GitManagerError);
const encodePreparePullRequestThreadResult = Schema.encodeSync(GitPreparePullRequestThreadResult);
const encodeGitActionProgressEvent = Schema.encodeSync(GitActionProgressEvent);

const decodeVcsStatusSubscriptionInput = Schema.decodeUnknownSync(VcsStatusSubscriptionInput);
const decodeVcsListRefsInput = Schema.decodeUnknownSync(VcsListRefsInput);
const decodeVcsRefreshStatusInput = Schema.decodeUnknownSync(
  Schema.Struct({
    cwd: Schema.String,
    localOnly: Schema.optional(Schema.Boolean),
    omitResult: Schema.optional(Schema.Boolean),
  }),
);
const decodeGitRunStackedActionInput = Schema.decodeUnknownSync(GitRunStackedActionInput);

const makeRefs = (name: string): VcsListRefsResultType => ({
  refs: [{ name, current: true, isDefault: true, worktreePath: "/repo" }],
  isRepo: true,
  hasPrimaryRemote: true,
  nextCursor: null,
  totalCount: 1,
});
const CACHED_REFS = makeRefs("main");
const LIVE_REFS = makeRefs("release");

const STACKED_ACTION_RESULT: GitRunStackedActionResult = {
  action: "commit_push",
  branch: { status: "skipped_not_requested" },
  commit: { status: "created", commitSha: "abc123", subject: "Test commit" },
  push: { status: "pushed", branch: "feature" },
  pr: { status: "skipped_not_requested" },
  toast: { title: "Changes pushed", cta: { kind: "none" } },
};

const PR_PREPARE_RESULT = {
  pullRequest: {
    number: 42,
    title: "Feature PR",
    url: "https://example.com/pr/42",
    baseBranch: "main",
    headBranch: "feature/pr",
    state: "open" as const,
  },
  branch: "feature/pr",
  worktreePath: null,
  isOnPullRequestHead: true,
};

const statusLocal = (refName = "feature/test", omitFiles = true): VcsStatusLocalResult => ({
  isRepo: true,
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName,
  hasWorkingTreeChanges: !omitFiles,
  workingTree: omitFiles
    ? { files: [], filesOmitted: true, fileCount: 0, insertions: 0, deletions: 0 }
    : { files: [{ path: "a.ts", insertions: 2, deletions: 1 }], insertions: 2, deletions: 1 },
});

const statusFull = (): VcsStatusResult => ({
  ...statusLocal(),
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
});

const remoteStatus = (aheadCount: number, behindCount: number, refsRevision?: number) => ({
  hasUpstream: true,
  aheadCount,
  behindCount,
  pr: null,
  ...(refsRevision === undefined ? {} : { refsRevision }),
});

const snapshotEvent = (
  refName: string,
  remote: ReturnType<typeof remoteStatus> | null,
  omitFiles = true,
): VcsStatusStreamEventType => ({
  _tag: "snapshot",
  local: statusLocal(refName, omitFiles),
  remote,
});

const vcsCacheKey = (environmentId: EnvironmentId, cwd: string) => `${environmentId}::${cwd}`;

const awaitSuccess = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  predicate: (value: A) => boolean = () => true,
) =>
  Story.awaitAtom(
    registry,
    atom,
    (result) => AsyncResult.isSuccess(result) && predicate(result.value),
  ).pipe(Effect.map(AsyncResult.getOrThrow));

const awaitReconnect = Effect.fn("VcsStory.awaitReconnect")(function* (
  state: Story.ClientStoryState,
  host: Story.HostRef,
  nextGeneration: number,
  backoffWait: Duration.Input = "2 seconds",
) {
  yield* state.awaitState(host.environmentId, (s) => s.phase === "backoff", "backoff");
  yield* TestClock.adjust(backoffWait);
  yield* state.awaitState(
    host.environmentId,
    (s) => s.phase === "connected" && s.generation >= nextGeneration,
    `connected gen >= ${nextGeneration}`,
  );
});

const flushMicrotasks = Effect.promise(() =>
  Promise.resolve()
    .then(() => Promise.resolve())
    .then(() => Promise.resolve()),
).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow));

const makeMicrotaskRegistry = () =>
  Story.atomRegistry({
    scheduleTask: (task) => {
      let cancelled = false;
      queueMicrotask(() => {
        if (!cancelled) task();
      });
      return () => {
        cancelled = true;
      };
    },
  });

const followCachedRefs = (state: Story.ClientStoryState, host: Story.HostRef, cwd: string) =>
  state
    .registry()
    .followStream(host.environmentId, Stream.unwrap(makeCachedVcsRefsChanges({ cwd, limit: 100 })))
    .pipe(Stream.provideContext(state.runtimeContext()));

const makeVcsRuntime = Effect.fn("VcsStory.makeVcsRuntime")(function* (
  state: Story.ClientStoryState,
) {
  const clock = yield* Clock.Clock;
  const scheduler = yield* Scheduler.Scheduler;
  const atomRuntime = Atom.runtime(
    Layer.mergeAll(
      state.runtimeLayer(),
      Layer.succeed(Clock.Clock, clock),
      Layer.succeed(Scheduler.Scheduler, scheduler),
    ),
  );
  return {
    vcs: createVcsEnvironmentAtoms(atomRuntime),
    git: createGitEnvironmentAtoms(atomRuntime),
    actions: createVcsActionManager(atomRuntime),
  };
});

type VcsRuntime = Effect.Success<ReturnType<typeof makeVcsRuntime>>;

interface VcsStoryContext extends VcsRuntime {
  readonly state: Story.ClientStoryState;
  readonly host: Story.HostRef;
  readonly fakeHost: FakeHost;
}

const runVcsStory = <E>(
  name: string,
  options: {
    readonly capabilities?: FakeHostOptions["capabilities"];
    readonly seedStorage?: (storage: InMemoryStorage, environmentId: EnvironmentId) => void;
  },
  body: (ctx: VcsStoryContext) => Effect.Effect<void, E, Scope.Scope>,
) => {
  const host = Story.Host.define(`env-${name}`, {
    label: name,
    httpBaseUrl: `https://${name}.example.test`,
    ...(options.capabilities ? { capabilities: options.capabilities } : {}),
  });
  const story = Story.make({
    name,
    hosts: [host],
    ...(options.seedStorage
      ? { seedStorage: (storage) => options.seedStorage!(storage, host.environmentId) }
      : {}),
  });
  return story(
    Story.Client.registerBearer(host),
    Story.Client.awaitConnected(host, { minGeneration: 1 }),
    Story.do(name, (state) =>
      Effect.gen(function* () {
        const runtime = yield* makeVcsRuntime(state);
        yield* body({
          state,
          host,
          fakeHost: state.host(host),
          ...runtime,
        });
      }),
    ),
  );
};

describe("Spec: VCS Subscriptions, Cached Refs, and Stacked Actions", () => {
  it.effect(
    "shares branch subscriptions and switches streams when vcsBranchStatus flips across reconnects",
    () =>
      runVcsStory(
        "vcs-branch-capability-flips",
        { capabilities: { repositoryIdentity: true, vcsBranchStatus: true } },
        ({ state, host, fakeHost, vcs }) =>
          Effect.gen(function* () {
            const released = yield* Queue.unbounded<string>();
            const invokedMethods: Array<string> = [];
            let currentRef = "main";

            const registerStream = (
              method: typeof WS_METHODS.subscribeVcsBranch | typeof WS_METHODS.subscribeVcsStatus,
              encode: (refName: string) => unknown,
            ) => {
              fakeHost.setRpcHandler(method, ({ socket, request, interrupted }) => {
                const refName = currentRef;
                return Effect.sync(() => {
                  invokedMethods.push(method);
                  socket.sendChunk(request.id, [encode(refName)]);
                }).pipe(
                  Effect.andThen(Deferred.await(interrupted)),
                  Effect.ensuring(Queue.offer(released, refName)),
                );
              });
            };

            registerStream(WS_METHODS.subscribeVcsBranch, (refName) =>
              encodeVcsBranchStatus({ refName, isRepo: true }),
            );
            registerStream(WS_METHODS.subscribeVcsStatus, (refName) =>
              encodeVcsStatusStreamEvent(snapshotEvent(refName, null)),
            );

            const registry = yield* Story.atomRegistry();
            const target = { environmentId: host.environmentId, input: { cwd: "/repo" } };
            const first = yield* Stream.toPull(
              AtomRegistry.toStreamResult(registry, vcs.branch(target)),
            );
            const second = yield* Stream.toPull(
              AtomRegistry.toStreamResult(registry, vcs.branch(target)),
            );

            expect(yield* first).toEqual([{ refName: "main", isRepo: true }]);
            expect(yield* second).toEqual([{ refName: "main", isRepo: true }]);
            expect(invokedMethods).toEqual([WS_METHODS.subscribeVcsBranch]);

            currentRef = "fallback";
            fakeHost.descriptor = {
              ...fakeHost.descriptor,
              capabilities: { repositoryIdentity: true, connectionProbe: true },
            };
            fakeHost.dropSockets({ code: 1012 });
            yield* awaitReconnect(state, host, 2);

            expect(yield* Queue.take(released)).toBe("main");
            expect(yield* first).toEqual([{ refName: "fallback", isRepo: true }]);
            expect(yield* second).toEqual([{ refName: "fallback", isRepo: true }]);
            expect(invokedMethods).toEqual([
              WS_METHODS.subscribeVcsBranch,
              WS_METHODS.subscribeVcsStatus,
            ]);

            currentRef = "restored";
            fakeHost.descriptor = {
              ...fakeHost.descriptor,
              capabilities: { ...fakeHost.descriptor.capabilities, vcsBranchStatus: true },
            };
            fakeHost.dropSockets({ code: 1012 });
            // Second immediate disconnect runs before the 30s stability window resets exponential backoff.
            yield* awaitReconnect(state, host, 3, "5 seconds");

            expect(yield* Queue.take(released)).toBe("fallback");
            expect(yield* first).toEqual([{ refName: "restored", isRepo: true }]);
            expect(yield* second).toEqual([{ refName: "restored", isRepo: true }]);
            expect(invokedMethods).toEqual([
              WS_METHODS.subscribeVcsBranch,
              WS_METHODS.subscribeVcsStatus,
              WS_METHODS.subscribeVcsBranch,
            ]);

            registry.dispose();
            expect(yield* Queue.take(released)).toBe("restored");
          }),
      ),
  );

  it.effect(
    "shares one status stream across modes, defaults omitWorkingTreeFiles, and invalidates refs on refsRevision",
    () =>
      runVcsStory(
        "vcs-status-modes-and-refs-revision",
        {
          seedStorage: (storage, envId) => {
            storage.vcsRefsCache.set(vcsCacheKey(envId, "/repo"), CACHED_REFS);
          },
        },
        ({ state, host, fakeHost, vcs }) =>
          Effect.gen(function* () {
            const subscriptions: Array<VcsStatusSubscriptionInputType> = [];
            let liveStreams = 0;
            let maxLiveStreams = 0;
            const localEvents = yield* Queue.unbounded<VcsStatusStreamEventType>();
            const fullEvents = yield* Queue.unbounded<VcsStatusStreamEventType>();
            const fullFilesEvents = yield* Queue.unbounded<VcsStatusStreamEventType>();

            fakeHost.setRpcHandler(
              WS_METHODS.subscribeVcsStatus,
              ({ socket, request, interrupted }) =>
                Effect.acquireUseRelease(
                  Effect.sync(() => {
                    const input = decodeVcsStatusSubscriptionInput(request.payload);
                    subscriptions.push(input);
                    liveStreams += 1;
                    maxLiveStreams = Math.max(maxLiveStreams, liveStreams);
                    return input.includeRemote === false
                      ? localEvents
                      : input.omitWorkingTreeFiles === false
                        ? fullFilesEvents
                        : fullEvents;
                  }),
                  (queue) =>
                    Effect.raceFirst(
                      Deferred.await(interrupted),
                      Effect.forever(
                        Queue.take(queue).pipe(
                          Effect.tap((event) =>
                            Effect.sync(() => {
                              socket.sendChunk(request.id, [encodeVcsStatusStreamEvent(event)]);
                            }),
                          ),
                        ),
                      ),
                    ),
                  () =>
                    Effect.sync(() => {
                      liveStreams -= 1;
                    }),
                ),
            );

            const registry = yield* makeMicrotaskRegistry();
            const envId = host.environmentId;
            const fullAtom = vcs.status({ environmentId: envId, input: { cwd: "/repo" } });
            const explicitFullAtom = vcs.status({
              environmentId: envId,
              input: { cwd: "/repo", includeRemote: true, omitWorkingTreeFiles: true },
            });
            const fullFilesAtom = vcs.status({
              environmentId: envId,
              input: { cwd: "/repo", omitWorkingTreeFiles: false },
            });
            const localAtom = vcs.status({
              environmentId: envId,
              input: { cwd: "/repo", includeRemote: false },
            });
            expect(explicitFullAtom).toBe(fullAtom);

            const refsStateAtom = vcsRefsCacheStateAtom({ environmentId: envId });
            const localSlim = { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true };
            const fullSlim = { cwd: "/repo", omitWorkingTreeFiles: true };
            const fullFiles = { cwd: "/repo", omitWorkingTreeFiles: false };

            const unmountLocal = registry.mount(localAtom);
            yield* Queue.offer(localEvents, snapshotEvent("feature/row", null));
            expect(
              yield* awaitSuccess(registry, localAtom, (v) => v.refName === "feature/row"),
            ).toMatchObject({
              refName: "feature/row",
              aheadCount: 0,
              workingTree: { filesOmitted: true },
            });
            expect(subscriptions).toEqual([localSlim]);
            expect(liveStreams).toBe(1);

            const unmountFull = registry.mount(fullAtom);
            expect(AsyncResult.isSuccess(registry.get(fullAtom))).toBe(true);
            yield* Queue.offer(fullEvents, snapshotEvent("feature/full", remoteStatus(3, 0)));
            expect(
              yield* awaitSuccess(registry, fullAtom, (v) => v.refName === "feature/full"),
            ).toMatchObject({
              refName: "feature/full",
              aheadCount: 3,
              workingTree: { filesOmitted: true },
            });
            expect(
              yield* awaitSuccess(registry, localAtom, (v) => v.refName === "feature/full"),
            ).toMatchObject({ refName: "feature/full", aheadCount: 3 });
            expect(registry.get(refsStateAtom).revision).toBe(0);
            expect(state.storage.counters.vcsRefsClears).toBe(0);

            const pushRemoteRevision = Effect.fn("VcsStory.pushRemoteRevision")(function* (
              behindCount: number,
              refsRevision: number,
            ) {
              yield* Queue.offer(fullEvents, {
                _tag: "remoteUpdated",
                remote: remoteStatus(3, behindCount, refsRevision),
              });
              yield* awaitSuccess(registry, fullAtom, (v) => v.behindCount === behindCount);
            });

            yield* pushRemoteRevision(1, 1);
            expect(registry.get(refsStateAtom).revision).toBe(1);
            expect(state.storage.counters.vcsRefsClears).toBe(1);
            expect(state.storage.vcsRefsCache.size).toBe(0);

            yield* pushRemoteRevision(2, 1);
            expect(registry.get(refsStateAtom).revision).toBe(1);
            expect(state.storage.counters.vcsRefsClears).toBe(1);

            yield* pushRemoteRevision(3, 2);
            expect(registry.get(refsStateAtom).revision).toBe(2);
            expect(state.storage.counters.vcsRefsClears).toBe(2);
            expect(subscriptions).toEqual([localSlim, fullSlim]);
            expect(liveStreams).toBe(1);
            expect(maxLiveStreams).toBe(1);

            const unmountFullFiles = registry.mount(fullFilesAtom);
            yield* Queue.offer(
              fullFilesEvents,
              snapshotEvent("feature/files", remoteStatus(3, 3, 2), false),
            );
            expect(
              yield* awaitSuccess(
                registry,
                fullFilesAtom,
                (v) => v.refName === "feature/files" && v.workingTree.filesOmitted !== true,
              ),
            ).toMatchObject({
              refName: "feature/files",
              workingTree: { files: [{ path: "a.ts", insertions: 2, deletions: 1 }] },
            });
            expect(subscriptions).toEqual([localSlim, fullSlim, fullFiles]);
            expect(liveStreams).toBe(1);
            expect(maxLiveStreams).toBe(1);

            unmountFullFiles();
            yield* flushMicrotasks;
            yield* Queue.offer(
              fullEvents,
              snapshotEvent("feature/full-after-commit", remoteStatus(3, 3, 2)),
            );
            expect(
              yield* awaitSuccess(
                registry,
                fullAtom,
                (v) => v.refName === "feature/full-after-commit",
              ),
            ).toMatchObject({ refName: "feature/full-after-commit", aheadCount: 3 });

            unmountFull();
            yield* flushMicrotasks;
            expect(AsyncResult.isSuccess(registry.get(localAtom))).toBe(true);
            yield* Queue.offer(localEvents, snapshotEvent("feature/local-only", null));
            expect(
              yield* awaitSuccess(registry, localAtom, (v) => v.refName === "feature/local-only"),
            ).toMatchObject({ refName: "feature/local-only", aheadCount: 0 });

            const unmountFullAgain = registry.mount(fullAtom);
            yield* Queue.offer(
              fullEvents,
              snapshotEvent("feature/full-again", remoteStatus(1, 0, 2)),
            );
            expect(
              yield* awaitSuccess(registry, fullAtom, (v) => v.refName === "feature/full-again"),
            ).toMatchObject({ refName: "feature/full-again", aheadCount: 1 });

            const expectedHistory = [localSlim, fullSlim, fullFiles, fullSlim, localSlim, fullSlim];
            expect(subscriptions).toEqual(expectedHistory);

            unmountFullAgain();
            unmountLocal();
            yield* flushMicrotasks;
            expect(subscriptions).toEqual(expectedHistory);
            expect(liveStreams).toBe(1);
            expect(maxLiveStreams).toBe(1);
          }),
      ),
  );

  it.effect(
    "emits cached refs first, refreshes on invalidation/reconnect, and invalidates across VCS commands",
    () =>
      runVcsStory(
        "vcs-refs-cache-restart-and-commands",
        {
          seedStorage: (storage, envId) => {
            storage.vcsRefsCache.set(vcsCacheKey(envId, "/repo"), CACHED_REFS);
          },
        },
        ({ state, host, fakeHost, vcs, git }) =>
          Effect.gen(function* () {
            const environmentId = host.environmentId;
            const listRequests = yield* Queue.unbounded<VcsListRefsInputType>();
            const liveGate = yield* Deferred.make<void>();
            const restartStarted = yield* Deferred.make<void>();
            const restartInterrupted = yield* Deferred.make<void>();
            const restartCalls = yield* Ref.make(0);
            const restartInterruptions = yield* Ref.make(0);
            const refsDigest = yield* Ref.make("refs-a");
            const refreshInputs: Array<ReturnType<typeof decodeVcsRefreshStatusInput>> = [];
            let pickerRefreshFails = false;

            fakeHost.setRpcHandler(WS_METHODS.vcsListRefs, ({ socket, request, interrupted }) =>
              Effect.gen(function* () {
                const input = decodeVcsListRefsInput(request.payload);
                yield* Queue.offer(listRequests, input);
                if (input.cwd === "/restart-repo") {
                  const count = yield* Ref.updateAndGet(restartCalls, (n) => n + 1);
                  if (count === 1) {
                    yield* Deferred.succeed(restartStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(interrupted)),
                      Effect.ensuring(
                        Ref.update(restartInterruptions, (n) => n + 1).pipe(
                          Effect.andThen(Deferred.succeed(restartInterrupted, undefined)),
                        ),
                      ),
                    );
                    return;
                  }
                  socket.sendExitSuccess(request.id, encodeVcsListRefsResult(LIVE_REFS));
                  return;
                }
                yield* Effect.raceFirst(
                  Deferred.await(interrupted),
                  Deferred.await(liveGate).pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        socket.sendExitSuccess(request.id, encodeVcsListRefsResult(LIVE_REFS));
                      }),
                    ),
                  ),
                );
              }),
            );

            fakeHost.setRpcHandler(WS_METHODS.vcsPull, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitFail(
                  request.id,
                  encodeGitCommandError(
                    new GitCommandError({
                      operation: "pull",
                      command: "git pull",
                      cwd: "/repo",
                      detail: "pull failed after fetching refs",
                    }),
                  ),
                );
              }),
            );

            fakeHost.setRpcHandler(WS_METHODS.vcsRefreshStatus, ({ socket, request }) =>
              Effect.gen(function* () {
                const input = decodeVcsRefreshStatusInput(request.payload);
                refreshInputs.push(input);
                if (input.localOnly && pickerRefreshFails) {
                  socket.sendExitFail(
                    request.id,
                    encodeGitManagerError(
                      new GitManagerError({
                        operation: "refreshStatus",
                        cwd: input.cwd,
                        detail: "local picker refresh failed",
                      }),
                    ),
                  );
                  return;
                }
                const digest = yield* Ref.get(refsDigest);
                socket.sendExitSuccess(
                  request.id,
                  encodeVcsRefreshStatusResponse(
                    input.omitResult
                      ? { omitted: true, refsDigest: digest }
                      : { ...statusFull(), refsDigest: digest },
                  ),
                );
              }),
            );

            fakeHost.setRpcHandler(WS_METHODS.gitPreparePullRequestThread, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitSuccess(
                  request.id,
                  encodePreparePullRequestThreadResult(PR_PREPARE_RESULT),
                );
              }),
            );

            const pull = yield* Stream.toPull(followCachedRefs(state, host, "/repo"));
            expect(yield* pull).toEqual([CACHED_REFS]);
            expect(yield* Queue.take(listRequests)).toEqual({ cwd: "/repo", limit: 100 });
            yield* Deferred.succeed(liveGate, undefined);
            expect(yield* pull).toEqual([LIVE_REFS]);
            expect(state.storage.vcsRefsCache.get(vcsCacheKey(environmentId, "/repo"))).toEqual(
              LIVE_REFS,
            );

            yield* Effect.scoped(
              Effect.gen(function* () {
                const registry = yield* Story.atomRegistry();
                const mountRef = Effect.fn("VcsStory.mountRef")(function* (
                  input: VcsListRefsInputType,
                ) {
                  const atom = vcs.listRefs({ environmentId, input });
                  yield* Effect.acquireRelease(
                    Effect.sync(() => registry.mount(atom)),
                    (unmount) => Effect.sync(unmount),
                  );
                  return atom;
                });

                const repoAtom = yield* mountRef({ cwd: "/repo", limit: 100 });
                expect(yield* Queue.take(listRequests)).toEqual({ cwd: "/repo", limit: 100 });
                yield* awaitSuccess(registry, repoAtom);

                invalidateVcsRefs(registry, { environmentId });
                expect(yield* Queue.take(listRequests)).toEqual({
                  cwd: "/repo",
                  limit: 100,
                  refresh: true,
                });

                const otherRepoAtom = yield* mountRef({ cwd: "/other-repo", limit: 100 });
                expect(yield* Queue.take(listRequests)).toEqual({
                  cwd: "/other-repo",
                  limit: 100,
                  refresh: true,
                });
                // Wait for the unfiltered refresh to commit serverRefsRevision before mounting a filtered query.
                yield* awaitSuccess(registry, otherRepoAtom);

                yield* mountRef({ cwd: "/other-repo", query: "release", limit: 100 });
                expect(yield* Queue.take(listRequests)).toEqual({
                  cwd: "/other-repo",
                  query: "release",
                  limit: 100,
                });
              }),
            );

            const restartFiber = yield* followCachedRefs(state, host, "/restart-repo").pipe(
              Stream.runHead,
              Effect.forkChild,
            );
            yield* Deferred.await(restartStarted);
            fakeHost.dropSockets({ code: 1012 });
            yield* Deferred.await(restartInterrupted);
            expect(yield* Ref.get(restartInterruptions)).toBe(1);
            yield* awaitReconnect(state, host, 2);
            expect(Option.getOrThrow(yield* Fiber.join(restartFiber))).toEqual(LIVE_REFS);
            expect(yield* Ref.get(restartCalls)).toBe(2);

            const registry = yield* Story.atomRegistry();
            const refsAtom = vcsRefsCacheStateAtom({ environmentId });
            const expectCounts = (count: number) => {
              expect(state.storage.counters.vcsRefsClears).toBe(count);
              expect(registry.get(refsAtom).revision).toBe(count);
            };
            const refreshRepo = (omitResult?: boolean) =>
              vcs.refreshStatus.run(registry, {
                environmentId,
                input: omitResult ? { cwd: "/repo", omitResult: true } : { cwd: "/repo" },
              });
            const refreshPicker = () =>
              vcs.refreshLocalStatusForPicker.run(registry, {
                environmentId,
                input: { cwd: "/repo" },
              });

            state.storage.vcsRefsCache.set(vcsCacheKey(environmentId, "/repo"), CACHED_REFS);
            expect(
              Exit.isFailure(
                yield* Effect.exit(
                  vcs.pull.run(registry, { environmentId, input: { cwd: "/repo" } }),
                ),
              ),
            ).toBe(true);
            expect(state.storage.vcsRefsCache.size).toBe(0);
            expectCounts(1);

            expect(Exit.isSuccess(yield* Effect.exit(refreshRepo()))).toBe(true);
            expectCounts(2);
            yield* refreshRepo();
            yield* refreshRepo(true);
            expectCounts(2);

            yield* Ref.set(refsDigest, "refs-b");
            yield* refreshRepo(true);
            expectCounts(3);

            yield* refreshPicker();
            expectCounts(3);

            pickerRefreshFails = true;
            expect(Exit.isFailure(yield* Effect.exit(refreshPicker()))).toBe(true);
            pickerRefreshFails = false;
            expectCounts(3);

            yield* Ref.set(refsDigest, "refs-c");
            yield* refreshPicker();
            expectCounts(4);
            expect(refreshInputs).toEqual([
              { cwd: "/repo" },
              { cwd: "/repo" },
              { cwd: "/repo", omitResult: true },
              { cwd: "/repo", omitResult: true },
              { cwd: "/repo", localOnly: true, omitResult: true },
              { cwd: "/repo", localOnly: true, omitResult: true },
              { cwd: "/repo", localOnly: true, omitResult: true },
            ]);

            expect(
              Exit.isSuccess(
                yield* Effect.exit(
                  git.preparePullRequestThread.run(registry, {
                    environmentId,
                    input: { cwd: "/repo", reference: "42", mode: "local" },
                  }),
                ),
              ),
            ).toBe(true);
            expectCounts(5);

            yield* refreshRepo();
            expectCounts(6);
            yield* refreshRepo();
            expectCounts(6);

            yield* Effect.exit(
              vcs.pull.run(registry, { environmentId, input: { cwd: "/repo-worktree" } }),
            );
            yield* refreshRepo();
            expectCounts(8);
          }),
      ),
  );

  it.effect(
    "streams runStackedAction over WS and invalidates refs on success, failure, and interruption",
    () =>
      runVcsStory("vcs-stacked-action-ref-invalidation", {}, ({ state, host, fakeHost, actions }) =>
        Effect.gen(function* () {
          const cwd = "/repo";
          const action = "commit_push" as const;
          const targetKey = { environmentId: host.environmentId, cwd };
          const ids = {
            success: "invalidate-success",
            failure: "invalidate-failure",
            interrupted: "invalidate-interrupted",
          };
          const transportIds = {
            success: createVcsActionTransportId(targetKey, ids.success),
            failure: createVcsActionTransportId(targetKey, ids.failure),
            interrupted: createVcsActionTransportId(targetKey, ids.interrupted),
          };
          const rpcInputs: Array<GitRunStackedActionInputType> = [];

          fakeHost.setRpcHandler(WS_METHODS.gitRunStackedAction, ({ socket, request }) =>
            Effect.sync(() => {
              const input = decodeGitRunStackedActionInput(request.payload);
              rpcInputs.push(input);
              if (input.actionId === transportIds.success) {
                socket.sendChunk(request.id, [
                  encodeGitActionProgressEvent({
                    kind: "action_finished",
                    actionId: transportIds.success,
                    cwd,
                    action,
                    result: STACKED_ACTION_RESULT,
                  }),
                ]);
                socket.sendExitSuccess(request.id, null);
                return;
              }
              if (input.actionId === transportIds.interrupted) {
                socket.sendExitInterrupt(request.id);
                return;
              }
              socket.sendChunk(request.id, [
                encodeGitActionProgressEvent({
                  kind: "action_failed",
                  actionId: transportIds.failure,
                  cwd,
                  action,
                  phase: "push",
                  message: "push failed after creating the branch",
                }),
              ]);
              socket.sendExitSuccess(request.id, null);
            }),
          );

          const registry = yield* Story.atomRegistry();
          const refsAtom = vcsRefsCacheStateAtom({ environmentId: host.environmentId });
          const cacheKey = vcsCacheKey(host.environmentId, cwd);

          const runStacked = (
            actionId: string,
            extra?: { threadId: ThreadId; projectId: ProjectId },
          ) => {
            state.storage.vcsRefsCache.set(cacheKey, CACHED_REFS);
            return Effect.promise(() =>
              runAtomCommand(
                registry,
                actions.runStackedAction(targetKey),
                { actionId, action, ...extra },
                { reportFailure: false, reportDefect: false },
              ),
            );
          };
          const expectInvalidated = (count: number) => {
            expect(registry.get(refsAtom).revision).toBe(count);
            expect(state.storage.counters.vcsRefsClears).toBe(count);
            expect(state.storage.vcsRefsCache.size).toBe(0);
          };

          expect(registry.get(refsAtom).revision).toBe(0);

          const threadId = ThreadId.make("thread-stacked-action");
          const projectId = ProjectId.make("project-stacked-action");
          const successResult = yield* runStacked(ids.success, { threadId, projectId });
          expect(AsyncResult.isSuccess(successResult)).toBe(true);
          expect(registry.get(actions.stateAtom(targetKey))).toEqual(EMPTY_VCS_ACTION_STATE);
          expectInvalidated(1);
          expect(rpcInputs).toEqual([
            { actionId: transportIds.success, cwd, action, threadId, projectId },
          ]);

          const failedResult = yield* runStacked(ids.failure);
          expect(AsyncResult.isFailure(failedResult)).toBe(true);
          expect(registry.get(actions.stateAtom(targetKey))).toMatchObject({
            isRunning: false,
            operation: "run_change_request",
            actionId: ids.failure,
            error: "Source control action 'commit_push' failed during push.",
          });
          expectInvalidated(2);

          const interruptedResult = yield* runStacked(ids.interrupted);
          expect(AsyncResult.isFailure(interruptedResult)).toBe(true);
          if (AsyncResult.isFailure(interruptedResult)) {
            expect(Cause.hasInterruptsOnly(interruptedResult.cause)).toBe(true);
          }
          expect(registry.get(actions.stateAtom(targetKey))).toEqual(EMPTY_VCS_ACTION_STATE);
          expectInvalidated(3);
        }),
      ),
  );
});
