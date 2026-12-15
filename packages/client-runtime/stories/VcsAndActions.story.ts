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
  type GitActionProgressEvent as GitActionProgressEventType,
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
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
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

const CACHED_REFS: VcsListRefsResultType = {
  refs: [
    {
      name: "main",
      current: true,
      isDefault: true,
      worktreePath: "/repo",
    },
  ],
  isRepo: true,
  hasPrimaryRemote: true,
  nextCursor: null,
  totalCount: 1,
};

const LIVE_REFS: VcsListRefsResultType = {
  ...CACHED_REFS,
  refs: [
    {
      name: "release",
      current: true,
      isDefault: true,
      worktreePath: "/repo",
    },
  ],
};

const STACKED_ACTION_RESULT: GitRunStackedActionResult = {
  action: "commit_push",
  branch: { status: "skipped_not_requested" },
  commit: { status: "created", commitSha: "abc123", subject: "Test commit" },
  push: { status: "pushed", branch: "feature" },
  pr: { status: "skipped_not_requested" },
  toast: { title: "Changes pushed", cta: { kind: "none" } },
};

const statusLocal = (overrides: Partial<VcsStatusLocalResult> = {}): VcsStatusLocalResult => ({
  isRepo: true,
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: "feature/test",
  hasWorkingTreeChanges: false,
  workingTree: {
    files: [],
    insertions: 0,
    deletions: 0,
  },
  ...overrides,
});

const statusFull = (overrides: Partial<VcsStatusResult> = {}): VcsStatusResult => ({
  ...statusLocal(),
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
  ...overrides,
});

const vcsCacheKey = (environmentId: EnvironmentId, cwd: string) => `${environmentId}::${cwd}`;

const makeVcsRuntime = Effect.fn("VcsStory.makeVcsRuntime")(function* (
  state: Story.ClientStoryState,
) {
  const clock = yield* Clock.Clock;
  const scheduler = yield* Scheduler.Scheduler;
  const layer = Layer.mergeAll(
    state.runtimeLayer(),
    Layer.succeed(Clock.Clock, clock),
    Layer.succeed(Scheduler.Scheduler, scheduler),
  );
  const atomRuntime = Atom.runtime(layer);
  return {
    atomRuntime,
    vcs: createVcsEnvironmentAtoms(atomRuntime),
    git: createGitEnvironmentAtoms(atomRuntime),
    actions: createVcsActionManager(atomRuntime),
  };
});

const makeScopedRegistry = (options?: Parameters<typeof AtomRegistry.make>[0]) =>
  Effect.acquireRelease(
    Effect.sync(() => AtomRegistry.make(options)),
    (registry) => Effect.sync(() => registry.dispose()),
  );

const waitForAtomResult = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  predicate: (value: A) => boolean,
) =>
  Effect.callback<A>((resume) => {
    const current = registry.get(atom);
    if (AsyncResult.isSuccess(current) && predicate(current.value)) {
      return resume(Effect.succeed(current.value));
    }
    const cancel = registry.subscribe(atom, (result) => {
      if (AsyncResult.isSuccess(result) && predicate(result.value)) {
        cancel();
        resume(Effect.succeed(result.value));
      }
    });
    return Effect.sync(cancel);
  });

const reconnectHost = Effect.fn("VcsStory.reconnectHost")(function* (
  state: Story.ClientStoryState,
  host: Story.HostRef,
  nextGeneration: number,
) {
  state.host(host).dropSockets({ code: 1012 });
  yield* state.awaitState(host.environmentId, (s) => s.phase === "backoff", "backoff");
  yield* TestClock.adjust("2 seconds");
  yield* state.awaitState(
    host.environmentId,
    (s) => s.phase === "connected" && s.generation >= nextGeneration,
    `connected gen >= ${nextGeneration}`,
  );
});

describe("Spec: VCS Subscriptions, Cached Refs, and Stacked Actions", () => {
  describe("branch subscriptions", () => {
    it.effect.each([true, false])(
      "shares and releases branch streams across session replacement (capability %s)",
      (supported) => {
        const host = Story.Host.define(`env-vcs-branch-${String(supported)}`, {
          label: "Branch Host",
          httpBaseUrl: "https://vcs-branch.example.test",
          capabilities: supported
            ? { repositoryIdentity: true, vcsBranchStatus: true }
            : { repositoryIdentity: true },
        });
        const story = Story.make({
          name: `vcs-branch-capability-${String(supported)}`,
          hosts: [host],
        });

        return story(
          Story.Client.registerBearer(host),
          Story.Client.awaitConnected(host, { minGeneration: 1 }),
          Story.do("share branch stream and flip vcsBranchStatus on reconnect", (state) =>
            Effect.gen(function* () {
              const h = state.host(host);
              const released = yield* Queue.unbounded<string>();
              const invokedMethods: Array<string> = [];
              let currentRef = "main";

              h.setRpcHandler(WS_METHODS.subscribeVcsBranch, ({ socket, request, interrupted }) => {
                const refName = currentRef;
                return Effect.sync(() => {
                  invokedMethods.push(WS_METHODS.subscribeVcsBranch);
                  socket.sendChunk(request.id, [encodeVcsBranchStatus({ refName, isRepo: true })]);
                }).pipe(
                  Effect.andThen(Deferred.await(interrupted)),
                  Effect.ensuring(Queue.offer(released, refName)),
                );
              });

              h.setRpcHandler(WS_METHODS.subscribeVcsStatus, ({ socket, request, interrupted }) => {
                const refName = currentRef;
                return Effect.sync(() => {
                  invokedMethods.push(WS_METHODS.subscribeVcsStatus);
                  socket.sendChunk(request.id, [
                    encodeVcsStatusStreamEvent({
                      _tag: "snapshot",
                      local: statusLocal({ refName }),
                      remote: null,
                    }),
                  ]);
                }).pipe(
                  Effect.andThen(Deferred.await(interrupted)),
                  Effect.ensuring(Queue.offer(released, refName)),
                );
              });

              const { vcs } = yield* makeVcsRuntime(state);
              const registry = yield* makeScopedRegistry();
              const target = { environmentId: host.environmentId, input: { cwd: "/repo" } };

              const first = yield* Stream.toPull(
                AtomRegistry.toStreamResult(registry, vcs.branch(target)),
              );
              expect(yield* first).toEqual([{ refName: "main", isRepo: true }]);

              const second = yield* Stream.toPull(
                AtomRegistry.toStreamResult(registry, vcs.branch(target)),
              );
              expect(yield* second).toEqual([{ refName: "main", isRepo: true }]);
              expect(invokedMethods).toEqual([
                supported ? WS_METHODS.subscribeVcsBranch : WS_METHODS.subscribeVcsStatus,
              ]);

              currentRef = "external";
              h.descriptor = {
                ...h.descriptor,
                capabilities: !supported
                  ? { ...h.descriptor.capabilities, vcsBranchStatus: true }
                  : { repositoryIdentity: true, connectionProbe: true },
              };
              yield* reconnectHost(state, host, 2);

              expect(yield* Queue.take(released)).toBe("main");
              expect(yield* first).toEqual([{ refName: "external", isRepo: true }]);
              expect(yield* second).toEqual([{ refName: "external", isRepo: true }]);
              expect(invokedMethods).toEqual([
                supported ? WS_METHODS.subscribeVcsBranch : WS_METHODS.subscribeVcsStatus,
                !supported ? WS_METHODS.subscribeVcsBranch : WS_METHODS.subscribeVcsStatus,
              ]);

              registry.dispose();
              expect(yield* Queue.take(released)).toBe("external");
            }),
          ),
        );
      },
    );
  });

  describe("status subscriptions", () => {
    it.effect("reloads ref lists when the server's ref revision moves", () => {
      const host = Story.Host.define("env-vcs-status-refs-revision", {
        label: "Status Revision Host",
        httpBaseUrl: "https://vcs-status-rev.example.test",
      });
      const story = Story.make({
        name: "vcs-status-refs-revision",
        hosts: [host],
        seedStorage: (storage) => {
          storage.vcsRefsCache.set(vcsCacheKey(host.environmentId, "/repo"), CACHED_REFS);
        },
      });

      return story(
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do("bump refs revision only when remote.refsRevision changes", (state) =>
          Effect.gen(function* () {
            const h = state.host(host);
            const events = yield* Queue.unbounded<VcsStatusStreamEventType>();

            h.setRpcHandler(WS_METHODS.subscribeVcsStatus, ({ socket, request, interrupted }) =>
              Effect.raceFirst(
                Deferred.await(interrupted),
                Effect.forever(
                  Queue.take(events).pipe(
                    Effect.tap((event) =>
                      Effect.sync(() => {
                        socket.sendChunk(request.id, [encodeVcsStatusStreamEvent(event)]);
                      }),
                    ),
                  ),
                ),
              ),
            );

            const { vcs } = yield* makeVcsRuntime(state);
            const registry = yield* makeScopedRegistry();
            const statuses = yield* Stream.toPull(
              AtomRegistry.toStreamResult(
                registry,
                vcs.status({ environmentId: host.environmentId, input: { cwd: "/repo" } }),
              ),
            );

            const local = statusLocal();
            const remoteEvent = (
              refsRevision: number | undefined,
              behindCount = 0,
            ): VcsStatusStreamEventType => ({
              _tag: "remoteUpdated",
              remote: {
                hasUpstream: true,
                aheadCount: 0,
                behindCount,
                pr: null,
                ...(refsRevision === undefined ? {} : { refsRevision }),
              },
            });

            const revisionAfter = Effect.fn("VcsStory.revisionAfter")(function* (
              event: VcsStatusStreamEventType,
            ) {
              yield* Queue.offer(events, event);
              yield* statuses;
              return registry.get(vcsRefsCacheStateAtom({ environmentId: host.environmentId }))
                .revision;
            });

            expect(
              yield* revisionAfter({
                _tag: "snapshot",
                local,
                remote: { hasUpstream: true, aheadCount: 0, behindCount: 0, pr: null },
              }),
            ).toBe(0);
            expect(state.storage.counters.vcsRefsClears).toBe(0);

            expect(yield* revisionAfter(remoteEvent(1, 1))).toBe(1);
            expect(state.storage.counters.vcsRefsClears).toBe(1);
            expect(state.storage.vcsRefsCache.size).toBe(0);

            expect(yield* revisionAfter(remoteEvent(1, 2))).toBe(1);
            expect(state.storage.counters.vcsRefsClears).toBe(1);

            expect(yield* revisionAfter(remoteEvent(2, 2))).toBe(2);
            expect(state.storage.counters.vcsRefsClears).toBe(2);
          }),
        ),
      );
    });

    it.effect("defaults omitWorkingTreeFiles to true and allows opting out", () => {
      const host = Story.Host.define("env-vcs-omit-files", {
        label: "Omit Files Host",
        httpBaseUrl: "https://vcs-omit-files.example.test",
      });
      const story = Story.make({
        name: "vcs-status-omit-working-tree-files",
        hosts: [host],
      });

      return story(
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do("subscribe slim by default and upgrade to full working tree files", (state) =>
          Effect.gen(function* () {
            const h = state.host(host);
            const inputs: Array<VcsStatusSubscriptionInputType> = [];

            h.setRpcHandler(WS_METHODS.subscribeVcsStatus, ({ socket, request, interrupted }) =>
              Effect.gen(function* () {
                const input = decodeVcsStatusSubscriptionInput(request.payload);
                inputs.push(input);
                const local = statusLocal({
                  workingTree: input.omitWorkingTreeFiles
                    ? { files: [], filesOmitted: true, fileCount: 1, insertions: 1, deletions: 0 }
                    : {
                        files: [{ path: "a.ts", insertions: 1, deletions: 0 }],
                        insertions: 1,
                        deletions: 0,
                      },
                });
                socket.sendChunk(request.id, [
                  encodeVcsStatusStreamEvent({ _tag: "snapshot", local, remote: null }),
                ]);
                yield* Deferred.await(interrupted);
              }),
            );

            const { vcs } = yield* makeVcsRuntime(state);
            const registry = yield* makeScopedRegistry();

            const summaryAtom = vcs.status({
              environmentId: host.environmentId,
              input: { cwd: "/repo" },
            });
            const fullAtom = vcs.status({
              environmentId: host.environmentId,
              input: { cwd: "/repo", omitWorkingTreeFiles: false },
            });

            const unmountSummary = registry.mount(summaryAtom);
            yield* Effect.addFinalizer(() => Effect.sync(unmountSummary));
            expect(
              (yield* waitForAtomResult(
                registry,
                summaryAtom,
                (value) => value.workingTree.filesOmitted === true,
              )).workingTree.filesOmitted,
            ).toBe(true);

            const unmountFull = registry.mount(fullAtom);
            yield* Effect.addFinalizer(() => Effect.sync(unmountFull));
            expect(
              (yield* waitForAtomResult(
                registry,
                fullAtom,
                (value) => value.workingTree.filesOmitted !== true,
              )).workingTree.files,
            ).toEqual([{ path: "a.ts", insertions: 1, deletions: 0 }]);

            expect(inputs).toEqual([
              { cwd: "/repo", omitWorkingTreeFiles: true },
              { cwd: "/repo", omitWorkingTreeFiles: false },
            ]);
          }),
        ),
      );
    });
  });

  describe("cached VCS refs", () => {
    it.effect("bypasses the server ref snapshot when a mounted list is invalidated", () => {
      const host = Story.Host.define("env-vcs-list-refs-refresh", {
        label: "List Refs Host",
        httpBaseUrl: "https://vcs-list-refs.example.test",
      });
      const story = Story.make({
        name: "vcs-list-refs-invalidation-refresh-flag",
        hosts: [host],
      });

      return story(
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do("pass refresh:true after invalidation and omit it on filtered queries", (state) =>
          Effect.gen(function* () {
            const h = state.host(host);
            const requests = yield* Queue.unbounded<VcsListRefsInputType>();

            h.setRpcHandler(WS_METHODS.vcsListRefs, ({ socket, request }) =>
              Effect.sync(() => {
                const input = decodeVcsListRefsInput(request.payload);
                Queue.offerUnsafe(requests, input);
                socket.sendExitSuccess(request.id, encodeVcsListRefsResult(LIVE_REFS));
              }),
            );

            const { vcs } = yield* makeVcsRuntime(state);
            const registry = yield* makeScopedRegistry();

            const repoAtom = vcs.listRefs({
              environmentId: host.environmentId,
              input: { cwd: "/repo", limit: 100 },
            });
            yield* Effect.acquireRelease(
              Effect.sync(() => registry.mount(repoAtom)),
              (unmount) => Effect.sync(unmount),
            );
            expect(yield* Queue.take(requests)).toEqual({ cwd: "/repo", limit: 100 });
            yield* waitForAtomResult(registry, repoAtom, () => true);

            invalidateVcsRefs(registry, { environmentId: host.environmentId });
            expect(yield* Queue.take(requests)).toEqual({
              cwd: "/repo",
              limit: 100,
              refresh: true,
            });

            const otherRepoAtom = vcs.listRefs({
              environmentId: host.environmentId,
              input: { cwd: "/other-repo", limit: 100 },
            });
            yield* Effect.acquireRelease(
              Effect.sync(() => registry.mount(otherRepoAtom)),
              (unmount) => Effect.sync(unmount),
            );
            expect(yield* Queue.take(requests)).toEqual({
              cwd: "/other-repo",
              limit: 100,
              refresh: true,
            });
            // Wait for the unfiltered refresh to commit its updated serverRefsRevision before mounting a filtered query.
            yield* waitForAtomResult(registry, otherRepoAtom, () => true);

            const filteredAtom = vcs.listRefs({
              environmentId: host.environmentId,
              input: { cwd: "/other-repo", query: "release", limit: 100 },
            });
            yield* Effect.acquireRelease(
              Effect.sync(() => registry.mount(filteredAtom)),
              (unmount) => Effect.sync(unmount),
            );
            expect(yield* Queue.take(requests)).toEqual({
              cwd: "/other-repo",
              query: "release",
              limit: 100,
            });
          }),
        ),
      );
    });

    it.effect("invalidates persisted refs when ref-affecting commands settle", () => {
      const host = Story.Host.define("env-vcs-command-invalidation", {
        label: "Command Invalidation Host",
        httpBaseUrl: "https://vcs-cmd-inv.example.test",
      });
      const story = Story.make({
        name: "vcs-ref-affecting-commands-invalidation",
        hosts: [host],
        seedStorage: (storage) => {
          storage.vcsRefsCache.set(vcsCacheKey(host.environmentId, "/repo"), CACHED_REFS);
        },
      });

      return story(
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do("exercise pull, refreshStatus, picker refresh, and PR prepare", (state) =>
          Effect.gen(function* () {
            const h = state.host(host);
            const refsDigest = yield* Ref.make("refs-a");
            let pickerRefreshFails = false;

            h.setRpcHandler(WS_METHODS.vcsPull, ({ socket, request }) =>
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

            h.setRpcHandler(WS_METHODS.vcsRefreshStatus, ({ socket, request }) =>
              Effect.gen(function* () {
                const input = decodeVcsRefreshStatusInput(request.payload);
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

            h.setRpcHandler(WS_METHODS.gitPreparePullRequestThread, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitSuccess(
                  request.id,
                  encodePreparePullRequestThreadResult({
                    pullRequest: {
                      number: 42,
                      title: "Feature PR",
                      url: "https://example.com/pr/42",
                      baseBranch: "main",
                      headBranch: "feature/pr",
                      state: "open",
                    },
                    branch: "feature/pr",
                    worktreePath: null,
                    isOnPullRequestHead: true,
                  }),
                );
              }),
            );

            const { vcs, git } = yield* makeVcsRuntime(state);
            const registry = yield* makeScopedRegistry();
            const envTarget = { environmentId: host.environmentId };

            const pullResult = yield* Effect.exit(
              vcs.pull.run(registry, {
                environmentId: host.environmentId,
                input: { cwd: "/repo" },
              }),
            );
            expect(Exit.isFailure(pullResult)).toBe(true);
            expect(state.storage.counters.vcsRefsClears).toBe(1);
            expect(state.storage.vcsRefsCache.size).toBe(0);
            expect(registry.get(vcsRefsCacheStateAtom(envTarget)).revision).toBe(1);

            const refreshResult = yield* Effect.exit(
              vcs.refreshStatus.run(registry, {
                environmentId: host.environmentId,
                input: { cwd: "/repo" },
              }),
            );
            expect(Exit.isSuccess(refreshResult)).toBe(true);
            expect(state.storage.counters.vcsRefsClears).toBe(2);
            expect(registry.get(vcsRefsCacheStateAtom(envTarget)).revision).toBe(2);

            const refreshStatus = vcs.refreshStatus.run(registry, {
              environmentId: host.environmentId,
              input: { cwd: "/repo" },
            });
            yield* refreshStatus;
            expect(state.storage.counters.vcsRefsClears).toBe(2);
            expect(registry.get(vcsRefsCacheStateAtom(envTarget)).revision).toBe(2);

            yield* Ref.set(refsDigest, "refs-b");
            yield* refreshStatus;
            expect(state.storage.counters.vcsRefsClears).toBe(3);
            expect(registry.get(vcsRefsCacheStateAtom(envTarget)).revision).toBe(3);

            yield* vcs.refreshLocalStatusForPicker.run(registry, {
              environmentId: host.environmentId,
              input: { cwd: "/repo" },
            });
            expect(state.storage.counters.vcsRefsClears).toBe(3);
            expect(registry.get(vcsRefsCacheStateAtom(envTarget)).revision).toBe(3);

            pickerRefreshFails = true;
            const pickerRefreshResult = yield* Effect.exit(
              vcs.refreshLocalStatusForPicker.run(registry, {
                environmentId: host.environmentId,
                input: { cwd: "/repo" },
              }),
            );
            pickerRefreshFails = false;
            expect(Exit.isFailure(pickerRefreshResult)).toBe(true);
            expect(state.storage.counters.vcsRefsClears).toBe(3);
            expect(registry.get(vcsRefsCacheStateAtom(envTarget)).revision).toBe(3);

            const prepareResult = yield* Effect.exit(
              git.preparePullRequestThread.run(registry, {
                environmentId: host.environmentId,
                input: { cwd: "/repo", reference: "42", mode: "local" },
              }),
            );
            expect(Exit.isSuccess(prepareResult)).toBe(true);
            expect(state.storage.counters.vcsRefsClears).toBe(4);
            expect(registry.get(vcsRefsCacheStateAtom(envTarget)).revision).toBe(4);

            yield* refreshStatus;
            expect(state.storage.counters.vcsRefsClears).toBe(5);
            expect(registry.get(vcsRefsCacheStateAtom(envTarget)).revision).toBe(5);

            yield* refreshStatus;
            expect(state.storage.counters.vcsRefsClears).toBe(5);
            expect(registry.get(vcsRefsCacheStateAtom(envTarget)).revision).toBe(5);

            yield* Effect.exit(
              vcs.pull.run(registry, {
                environmentId: host.environmentId,
                input: { cwd: "/repo-worktree" },
              }),
            );
            yield* refreshStatus;
            expect(state.storage.counters.vcsRefsClears).toBe(7);
            expect(registry.get(vcsRefsCacheStateAtom(envTarget)).revision).toBe(7);
          }),
        ),
      );
    });

    it.effect("invalidates cached refs when refreshStatus omits the status body", () => {
      const host = Story.Host.define("env-vcs-refresh-omit-body", {
        label: "Refresh Omit Body Host",
        httpBaseUrl: "https://vcs-refresh-omit.example.test",
      });
      const story = Story.make({
        name: "vcs-refresh-status-omit-body",
        hosts: [host],
      });

      return story(
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do("dedup refsDigest across omitResult and picker refreshes", (state) =>
          Effect.gen(function* () {
            const h = state.host(host);
            const refsDigest = yield* Ref.make("digest-a");
            const receivedInputs: Array<ReturnType<typeof decodeVcsRefreshStatusInput>> = [];

            h.setRpcHandler(WS_METHODS.vcsRefreshStatus, ({ socket, request }) =>
              Effect.gen(function* () {
                const input = decodeVcsRefreshStatusInput(request.payload);
                receivedInputs.push(input);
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

            const { vcs } = yield* makeVcsRuntime(state);
            const registry = yield* makeScopedRegistry();
            const envTarget = { environmentId: host.environmentId };

            yield* vcs.refreshStatus.run(registry, {
              environmentId: host.environmentId,
              input: { cwd: "/repo", omitResult: true },
            });
            expect(state.storage.counters.vcsRefsClears).toBe(1);
            expect(registry.get(vcsRefsCacheStateAtom(envTarget)).revision).toBe(1);

            yield* vcs.refreshStatus.run(registry, {
              environmentId: host.environmentId,
              input: { cwd: "/repo", omitResult: true },
            });
            expect(state.storage.counters.vcsRefsClears).toBe(1);

            yield* Ref.set(refsDigest, "digest-b");
            yield* vcs.refreshLocalStatusForPicker.run(registry, {
              environmentId: host.environmentId,
              input: { cwd: "/repo" },
            });
            expect(state.storage.counters.vcsRefsClears).toBe(2);
            expect(registry.get(vcsRefsCacheStateAtom(envTarget)).revision).toBe(2);
            expect(receivedInputs).toEqual([
              { cwd: "/repo", omitResult: true },
              { cwd: "/repo", omitResult: true },
              { cwd: "/repo", localOnly: true, omitResult: true },
            ]);
          }),
        ),
      );
    });

    it.effect("cancels an in-flight refresh and restarts when the RPC session changes", () => {
      const host = Story.Host.define("env-vcs-refs-session-restart", {
        label: "Refs Restart Host",
        httpBaseUrl: "https://vcs-refs-restart.example.test",
      });
      const story = Story.make({
        name: "vcs-refs-session-change-restart",
        hosts: [host],
      });

      return story(
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do("interrupt in-flight vcsListRefs on socket drop and retry on reconnect", (state) =>
          Effect.gen(function* () {
            const h = state.host(host);
            const started = yield* Deferred.make<void>();
            const interruptedSeen = yield* Deferred.make<void>();
            const calls = yield* Ref.make(0);
            const interruptions = yield* Ref.make(0);

            h.setRpcHandler(WS_METHODS.vcsListRefs, ({ socket, request, interrupted }) =>
              Effect.gen(function* () {
                const count = yield* Ref.updateAndGet(calls, (n) => n + 1);
                if (count === 1) {
                  yield* Deferred.succeed(started, undefined).pipe(
                    Effect.andThen(Deferred.await(interrupted)),
                    Effect.ensuring(
                      Ref.update(interruptions, (n) => n + 1).pipe(
                        Effect.andThen(Deferred.succeed(interruptedSeen, undefined)),
                      ),
                    ),
                  );
                  return;
                }
                socket.sendExitSuccess(request.id, encodeVcsListRefsResult(LIVE_REFS));
              }),
            );

            const fiber = yield* state
              .registry()
              .followStream(
                host.environmentId,
                Stream.unwrap(makeCachedVcsRefsChanges({ cwd: "/repo", limit: 100 })),
              )
              .pipe(
                Stream.provideContext(state.runtimeContext()),
                Stream.runHead,
                Effect.forkChild,
              );

            yield* Deferred.await(started);
            h.dropSockets({ code: 1012 });
            yield* Deferred.await(interruptedSeen);
            expect(yield* Ref.get(interruptions)).toBe(1);

            yield* state.awaitState(host.environmentId, (s) => s.phase === "backoff", "backoff");
            yield* TestClock.adjust("2 seconds");
            yield* state.awaitState(
              host.environmentId,
              (s) => s.phase === "connected" && s.generation >= 2,
              "connected gen >= 2",
            );

            expect(Option.getOrThrow(yield* Fiber.join(fiber))).toEqual(LIVE_REFS);
            expect(yield* Ref.get(calls)).toBe(2);
          }),
        ),
      );
    });

    it.effect("emits persisted refs before a live refresh", () => {
      const host = Story.Host.define("env-vcs-refs-cache-first", {
        label: "Cache First Host",
        httpBaseUrl: "https://vcs-cache-first.example.test",
      });
      const story = Story.make({
        name: "vcs-refs-cache-first-emission",
        hosts: [host],
        seedStorage: (storage) => {
          storage.vcsRefsCache.set(vcsCacheKey(host.environmentId, "/repo"), CACHED_REFS);
        },
      });

      return story(
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do("emit CACHED_REFS before live vcsListRefs settles", (state) =>
          Effect.gen(function* () {
            const h = state.host(host);
            const liveGate = yield* Deferred.make<void>();

            h.setRpcHandler(WS_METHODS.vcsListRefs, ({ socket, request, interrupted }) =>
              Effect.raceFirst(
                Deferred.await(interrupted),
                Deferred.await(liveGate).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      socket.sendExitSuccess(request.id, encodeVcsListRefsResult(LIVE_REFS));
                    }),
                  ),
                ),
              ),
            );

            const pull = yield* Stream.toPull(
              state
                .registry()
                .followStream(
                  host.environmentId,
                  Stream.unwrap(makeCachedVcsRefsChanges({ cwd: "/repo", limit: 100 })),
                )
                .pipe(Stream.provideContext(state.runtimeContext())),
            );

            expect(yield* pull).toEqual([CACHED_REFS]);
            yield* Deferred.succeed(liveGate, undefined);
            expect(yield* pull).toEqual([LIVE_REFS]);
            expect(
              state.storage.vcsRefsCache.get(vcsCacheKey(host.environmentId, "/repo")),
            ).toEqual(LIVE_REFS);
          }),
        ),
      );
    });
  });

  describe("shared VCS status streams", () => {
    it.effect(
      "hands off between local-only, full, and full-files status streams with at most one live subscription",
      () => {
        const host = Story.Host.define("env-vcs-shared-status-handoff", {
          label: "Shared Status Host",
          httpBaseUrl: "https://vcs-shared-status.example.test",
        });
        const story = Story.make({
          name: "vcs-shared-status-upgrade-downgrade-handoff",
          hosts: [host],
        });

        return story(
          Story.Client.registerBearer(host),
          Story.Client.awaitConnected(host, { minGeneration: 1 }),
          Story.do("upgrade and downgrade modes while keeping at most one live stream", (state) =>
            Effect.gen(function* () {
              const h = state.host(host);
              const subscriptions: Array<VcsStatusSubscriptionInputType> = [];
              let liveStreams = 0;
              let maxLiveStreams = 0;
              const fullEvents = yield* Queue.unbounded<VcsStatusStreamEventType>();
              const fullFilesEvents = yield* Queue.unbounded<VcsStatusStreamEventType>();
              const localEvents = yield* Queue.unbounded<VcsStatusStreamEventType>();

              h.setRpcHandler(WS_METHODS.subscribeVcsStatus, ({ socket, request, interrupted }) =>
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

              const { vcs } = yield* makeVcsRuntime(state);
              const registry = yield* makeScopedRegistry({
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

              const fullAtom = vcs.status({
                environmentId: host.environmentId,
                input: { cwd: "/repo" },
              });
              const explicitFullAtom = vcs.status({
                environmentId: host.environmentId,
                input: { cwd: "/repo", includeRemote: true, omitWorkingTreeFiles: true },
              });
              const fullFilesAtom = vcs.status({
                environmentId: host.environmentId,
                input: { cwd: "/repo", omitWorkingTreeFiles: false },
              });
              const localAtom = vcs.status({
                environmentId: host.environmentId,
                input: { cwd: "/repo", includeRemote: false },
              });
              expect(explicitFullAtom).toBe(fullAtom);

              const localSnapshot = (refName: string, omitFiles = true): VcsStatusLocalResult => ({
                isRepo: true,
                hasPrimaryRemote: true,
                isDefaultRef: false,
                refName,
                hasWorkingTreeChanges: !omitFiles,
                workingTree: omitFiles
                  ? { files: [], filesOmitted: true, fileCount: 0, insertions: 0, deletions: 0 }
                  : {
                      files: [{ path: "a.ts", insertions: 2, deletions: 1 }],
                      insertions: 2,
                      deletions: 1,
                    },
              });

              const flushMicrotasks = Effect.promise(() =>
                Promise.resolve()
                  .then(() => Promise.resolve())
                  .then(() => Promise.resolve()),
              ).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow));

              // 1. Repository row mounts first: starts a single local-only slim stream.
              const unmountLocal = registry.mount(localAtom);
              yield* Effect.addFinalizer(() => Effect.sync(unmountLocal));
              yield* Queue.offer(localEvents, {
                _tag: "snapshot",
                local: localSnapshot("feature/row"),
                remote: null,
              });
              expect(
                yield* waitForAtomResult(
                  registry,
                  localAtom,
                  (value) => value.refName === "feature/row",
                ),
              ).toMatchObject({ refName: "feature/row", aheadCount: 0 });
              expect(subscriptions).toEqual([
                { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true },
              ]);
              expect(liveStreams).toBe(1);

              // 2. Git actions opens: upgrades to full slim, immediately cancels the local stream, and keeps the cached value.
              const unmountFull = registry.mount(fullAtom);
              expect(AsyncResult.isSuccess(registry.get(fullAtom))).toBe(true);
              yield* Queue.offer(fullEvents, {
                _tag: "snapshot",
                local: localSnapshot("feature/full"),
                remote: { hasUpstream: true, aheadCount: 3, behindCount: 1, pr: null },
              });
              expect(
                yield* waitForAtomResult(
                  registry,
                  fullAtom,
                  (value) => value.refName === "feature/full",
                ),
              ).toMatchObject({ refName: "feature/full", aheadCount: 3 });
              expect(
                yield* waitForAtomResult(
                  registry,
                  localAtom,
                  (value) => value.refName === "feature/full",
                ),
              ).toMatchObject({ refName: "feature/full", aheadCount: 3 });
              expect(subscriptions).toEqual([
                { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true },
                { cwd: "/repo", omitWorkingTreeFiles: true },
              ]);
              expect(liveStreams).toBe(1);
              expect(maxLiveStreams).toBe(1);

              // 3. Commit dialog opens: upgrades to full-files, then closes back to full slim.
              const unmountFullFiles = registry.mount(fullFilesAtom);
              yield* Queue.offer(fullFilesEvents, {
                _tag: "snapshot",
                local: localSnapshot("feature/files", false),
                remote: { hasUpstream: true, aheadCount: 3, behindCount: 1, pr: null },
              });
              expect(
                yield* waitForAtomResult(
                  registry,
                  fullFilesAtom,
                  (value) =>
                    value.refName === "feature/files" && value.workingTree.filesOmitted !== true,
                ),
              ).toMatchObject({
                refName: "feature/files",
                workingTree: { files: [{ path: "a.ts", insertions: 2, deletions: 1 }] },
              });
              expect(subscriptions).toEqual([
                { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true },
                { cwd: "/repo", omitWorkingTreeFiles: true },
                { cwd: "/repo", omitWorkingTreeFiles: false },
              ]);
              expect(liveStreams).toBe(1);
              expect(maxLiveStreams).toBe(1);

              unmountFullFiles();
              yield* flushMicrotasks;
              yield* Queue.offer(fullEvents, {
                _tag: "snapshot",
                local: localSnapshot("feature/full-after-commit"),
                remote: { hasUpstream: true, aheadCount: 3, behindCount: 1, pr: null },
              });
              expect(
                yield* waitForAtomResult(
                  registry,
                  fullAtom,
                  (value) => value.refName === "feature/full-after-commit",
                ),
              ).toMatchObject({ refName: "feature/full-after-commit", aheadCount: 3 });
              expect(subscriptions).toEqual([
                { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true },
                { cwd: "/repo", omitWorkingTreeFiles: true },
                { cwd: "/repo", omitWorkingTreeFiles: false },
                { cwd: "/repo", omitWorkingTreeFiles: true },
              ]);
              expect(liveStreams).toBe(1);
              expect(maxLiveStreams).toBe(1);

              // 4. Git actions closes: downgrades back to local, immediately cancels the full stream, and retains the last value.
              unmountFull();
              yield* flushMicrotasks;
              expect(AsyncResult.isSuccess(registry.get(localAtom))).toBe(true);
              yield* Queue.offer(localEvents, {
                _tag: "snapshot",
                local: localSnapshot("feature/local-only"),
                remote: null,
              });
              expect(
                yield* waitForAtomResult(
                  registry,
                  localAtom,
                  (value) => value.refName === "feature/local-only",
                ),
              ).toMatchObject({ refName: "feature/local-only", aheadCount: 0 });
              expect(subscriptions).toEqual([
                { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true },
                { cwd: "/repo", omitWorkingTreeFiles: true },
                { cwd: "/repo", omitWorkingTreeFiles: false },
                { cwd: "/repo", omitWorkingTreeFiles: true },
                { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true },
              ]);
              expect(liveStreams).toBe(1);
              expect(maxLiveStreams).toBe(1);

              // 5. Re-open full, then close full and local in the same turn: no trailing local-only RPC opens.
              const unmountFullAgain = registry.mount(fullAtom);
              yield* Queue.offer(fullEvents, {
                _tag: "snapshot",
                local: localSnapshot("feature/full-again"),
                remote: { hasUpstream: true, aheadCount: 1, behindCount: 0, pr: null },
              });
              expect(
                yield* waitForAtomResult(
                  registry,
                  fullAtom,
                  (value) => value.refName === "feature/full-again",
                ),
              ).toMatchObject({ refName: "feature/full-again", aheadCount: 1 });
              expect(subscriptions).toEqual([
                { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true },
                { cwd: "/repo", omitWorkingTreeFiles: true },
                { cwd: "/repo", omitWorkingTreeFiles: false },
                { cwd: "/repo", omitWorkingTreeFiles: true },
                { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true },
                { cwd: "/repo", omitWorkingTreeFiles: true },
              ]);

              unmountFullAgain();
              unmountLocal();
              yield* flushMicrotasks;
              expect(subscriptions).toEqual([
                { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true },
                { cwd: "/repo", omitWorkingTreeFiles: true },
                { cwd: "/repo", omitWorkingTreeFiles: false },
                { cwd: "/repo", omitWorkingTreeFiles: true },
                { cwd: "/repo", includeRemote: false, omitWorkingTreeFiles: true },
                { cwd: "/repo", omitWorkingTreeFiles: true },
              ]);
              expect(liveStreams).toBe(1);
              expect(maxLiveStreams).toBe(1);
            }),
          ),
        );
      },
    );
  });

  describe("stacked actions", () => {
    it.effect(
      "invalidates persisted refs after successful, failed, and interrupted stacked actions",
      () => {
        const host = Story.Host.define("env-vcs-stacked-actions", {
          label: "Stacked Action Host",
          httpBaseUrl: "https://vcs-stacked.example.test",
        });
        const story = Story.make({
          name: "vcs-stacked-action-ref-invalidation",
          hosts: [host],
        });

        return story(
          Story.Client.registerBearer(host),
          Story.Client.awaitConnected(host, { minGeneration: 1 }),
          Story.do("run stacked actions over real WS and verify ref cache invalidation", (state) =>
            Effect.gen(function* () {
              const h = state.host(host);
              const cwd = "/repo";
              const action = "commit_push" as const;
              const targetKey = { environmentId: host.environmentId, cwd };
              const successfulActionId = "invalidate-success";
              const failedActionId = "invalidate-failure";
              const interruptedActionId = "invalidate-interrupted";
              const successfulTransportActionId = createVcsActionTransportId(
                targetKey,
                successfulActionId,
              );
              const failedTransportActionId = createVcsActionTransportId(targetKey, failedActionId);
              const interruptedTransportActionId = createVcsActionTransportId(
                targetKey,
                interruptedActionId,
              );
              const rpcInputs: Array<GitRunStackedActionInputType> = [];

              h.setRpcHandler(WS_METHODS.gitRunStackedAction, ({ socket, request }) =>
                Effect.sync(() => {
                  const input = decodeGitRunStackedActionInput(request.payload);
                  rpcInputs.push(input);
                  if (input.actionId === successfulTransportActionId) {
                    const event: GitActionProgressEventType = {
                      kind: "action_finished",
                      actionId: successfulTransportActionId,
                      cwd,
                      action,
                      result: STACKED_ACTION_RESULT,
                    };
                    socket.sendChunk(request.id, [encodeGitActionProgressEvent(event)]);
                    socket.sendExitSuccess(request.id, null);
                    return;
                  }
                  if (input.actionId === interruptedTransportActionId) {
                    socket.sendExitInterrupt(request.id);
                    return;
                  }
                  const event: GitActionProgressEventType = {
                    kind: "action_failed",
                    actionId: failedTransportActionId,
                    cwd,
                    action,
                    phase: "push",
                    message: "push failed after creating the branch",
                  };
                  socket.sendChunk(request.id, [encodeGitActionProgressEvent(event)]);
                  socket.sendExitSuccess(request.id, null);
                }),
              );

              const { actions } = yield* makeVcsRuntime(state);
              const registry = yield* makeScopedRegistry();
              const refsStateAtom = vcsRefsCacheStateAtom({ environmentId: host.environmentId });
              const cacheKey = vcsCacheKey(host.environmentId, cwd);

              expect(registry.get(refsStateAtom).revision).toBe(0);

              state.storage.vcsRefsCache.set(cacheKey, CACHED_REFS);
              const threadId = ThreadId.make("thread-stacked-action");
              const projectId = ProjectId.make("project-stacked-action");
              const successfulResult = yield* Effect.promise(() =>
                runAtomCommand(
                  registry,
                  actions.runStackedAction(targetKey),
                  {
                    actionId: successfulActionId,
                    action,
                    threadId,
                    projectId,
                  },
                  { reportFailure: false, reportDefect: false },
                ),
              );

              expect(AsyncResult.isSuccess(successfulResult)).toBe(true);
              expect(registry.get(actions.stateAtom(targetKey))).toEqual(EMPTY_VCS_ACTION_STATE);
              expect(registry.get(refsStateAtom).revision).toBe(1);
              expect(state.storage.counters.vcsRefsClears).toBe(1);
              expect(state.storage.vcsRefsCache.size).toBe(0);
              expect(rpcInputs).toEqual([
                { actionId: successfulTransportActionId, cwd, action, threadId, projectId },
              ]);

              state.storage.vcsRefsCache.set(cacheKey, CACHED_REFS);
              const failedResult = yield* Effect.promise(() =>
                runAtomCommand(
                  registry,
                  actions.runStackedAction(targetKey),
                  {
                    actionId: failedActionId,
                    action,
                  },
                  { reportFailure: false, reportDefect: false },
                ),
              );

              expect(AsyncResult.isFailure(failedResult)).toBe(true);
              expect(registry.get(actions.stateAtom(targetKey))).toMatchObject({
                isRunning: false,
                operation: "run_change_request",
                actionId: failedActionId,
                error: "Source control action 'commit_push' failed during push.",
              });
              expect(registry.get(refsStateAtom).revision).toBe(2);
              expect(state.storage.counters.vcsRefsClears).toBe(2);
              expect(state.storage.vcsRefsCache.size).toBe(0);

              state.storage.vcsRefsCache.set(cacheKey, CACHED_REFS);
              const interruptedResult = yield* Effect.promise(() =>
                runAtomCommand(
                  registry,
                  actions.runStackedAction(targetKey),
                  {
                    actionId: interruptedActionId,
                    action,
                  },
                  { reportFailure: false, reportDefect: false },
                ),
              );

              expect(AsyncResult.isFailure(interruptedResult)).toBe(true);
              if (AsyncResult.isFailure(interruptedResult)) {
                expect(Cause.hasInterruptsOnly(interruptedResult.cause)).toBe(true);
              }
              expect(registry.get(actions.stateAtom(targetKey))).toEqual(EMPTY_VCS_ACTION_STATE);
              expect(registry.get(refsStateAtom).revision).toBe(3);
              expect(state.storage.counters.vcsRefsClears).toBe(3);
              expect(state.storage.vcsRefsCache.size).toBe(0);
            }),
          ),
        );
      },
    );
  });
});
