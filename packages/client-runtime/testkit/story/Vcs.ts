import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  GitActionProgressEvent,
  GitCommandError,
  GitManagerError,
  GitPreparePullRequestThreadResult,
  GitRunStackedActionInput,
  VcsBranchStatus,
  VcsListRefsInput,
  VcsListRefsResult,
  VcsRefreshStatusResponse,
  VcsStatusStreamEvent,
  VcsStatusSubscriptionInput,
  type GitRunStackedActionInput as GitRunStackedActionInputType,
  type GitRunStackedActionResult,
  type VcsBranchStatus as VcsBranchStatusType,
  type VcsListRefsInput as VcsListRefsInputType,
  type VcsListRefsResult as VcsListRefsResultType,
  type VcsStatusLocalResult,
  type VcsStatusResult,
  type VcsStatusStreamEvent as VcsStatusStreamEventType,
  type VcsStatusSubscriptionInput as VcsStatusSubscriptionInputType,
} from "@t3tools/contracts/git";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { expect } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { createGitEnvironmentAtoms } from "../../src/state/git.ts";
import { runAtomCommand } from "../../src/state/runtime.ts";
import { createVcsEnvironmentAtoms, makeCachedVcsRefsChanges } from "../../src/state/vcs.ts";
import {
  createVcsActionManager,
  createVcsActionTransportId,
  EMPTY_VCS_ACTION_STATE,
} from "../../src/state/vcsAction.ts";
import { invalidateVcsRefs, vcsRefsCacheStateAtom } from "../../src/state/vcsRefInvalidation.ts";
import { FakeWebSocket, type FakeHost, type FakeHostOptions } from "../FakeHost.ts";
import type { InMemoryStorage } from "../FakePlatform.ts";
import { Client, Host, doStep, expectStep } from "./Actors.ts";
import {
  ClientStoryStepError,
  atomRegistry as makeAtomRegistry,
  awaitAtom,
  createHostStore,
  makeAtomRuntime,
  recordRpcStream,
  type ClientStoryState,
  type HostRef,
  type RecordedRpcSubscription,
  type RpcStreamRecorder,
  type StoryStep,
} from "./Runner.ts";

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

interface RemoteStatusInput {
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly refsRevision?: number;
}

const makeRemoteStatus = (input: RemoteStatusInput) => ({
  hasUpstream: true,
  aheadCount: input.aheadCount,
  behindCount: input.behindCount,
  pr: null,
  ...(input.refsRevision === undefined ? {} : { refsRevision: input.refsRevision }),
});

const vcsCacheKey = (environmentId: EnvironmentId, cwd: string) => `${environmentId}::${cwd}`;

type StatusChannel = "local" | "full" | "fullFiles";

const channelOf = (input: VcsStatusSubscriptionInputType): StatusChannel =>
  input.includeRemote === false
    ? "local"
    : input.omitWorkingTreeFiles === false
      ? "fullFiles"
      : "full";

type StackedActionOutcome =
  | "success"
  | "interrupt"
  | {
      readonly failPhase: "branch" | "commit" | "pr" | "push" | null;
      readonly message: string;
    };

interface VcsOpenOptions {
  readonly registry?: "default" | "microtask";
  readonly branchStream?: { readonly initialRef: string };
  readonly statusStream?: true;
  readonly refsServer?: {
    readonly gateLive?: boolean;
    readonly restartCwd?: string;
    readonly failFirstList?: boolean;
    readonly initialDigest?: string;
    readonly pullFails?: boolean;
    readonly listRefsFailure?: string;
  };
  readonly stackedActions?: {
    readonly cwd: string;
    readonly action: GitRunStackedActionInputType["action"];
    readonly outcomes: Readonly<Record<string, StackedActionOutcome>>;
  };
}

interface VcsCommandInputMap {
  readonly pull: { readonly cwd: string };
  readonly refreshStatus: { readonly cwd: string; readonly omitResult?: boolean };
  readonly refreshPicker: { readonly cwd: string };
  readonly preparePullRequestThread: {
    readonly cwd: string;
    readonly reference: string;
    readonly mode: "local" | "worktree";
  };
}

type VcsAtoms = ReturnType<typeof createVcsEnvironmentAtoms>;
type RefreshStatusInput = ReturnType<typeof decodeVcsRefreshStatusInput>;

const toStepError = (cause: unknown) =>
  new ClientStoryStepError({
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });

const makeBoxContext = Effect.fn("VcsStory.makeBoxContext")(function* () {
  return {
    runtime: undefined as
      | {
          readonly vcs: VcsAtoms;
          readonly git: ReturnType<typeof createGitEnvironmentAtoms>;
          readonly actions: ReturnType<typeof createVcsActionManager>;
          registry: AtomRegistry.AtomRegistry | undefined;
        }
      | undefined,
    registryUnmounts: [] as Array<() => void>,
    branchCurrentRef: "main",
    branchMethods: [] as Array<string>,
    branchSubs: [] as Array<{
      readonly refName: string;
      readonly sub: RecordedRpcSubscription<string>;
    }>,
    branchPulls: new Map<
      string,
      Effect.Effect<ReadonlyArray<VcsBranchStatusType>, ClientStoryStepError>
    >(),
    statusRecorder: undefined as RpcStreamRecorder<VcsStatusStreamEventType> | undefined,
    statusSubscriptions: [] as Array<VcsStatusSubscriptionInputType>,
    statusMaxLiveStreams: 0,
    statusChannelSubs: new Map<StatusChannel, RecordedRpcSubscription<VcsStatusStreamEventType>>(),
    statusPending: {
      local: [] as Array<VcsStatusStreamEventType>,
      full: [] as Array<VcsStatusStreamEventType>,
      fullFiles: [] as Array<VcsStatusStreamEventType>,
    },
    statusAtoms: new Map<string, ReturnType<VcsAtoms["status"]>>(),
    statusUnmounts: new Map<string, () => void>(),
    listRequests: yield* Queue.unbounded<VcsListRefsInputType>(),
    liveRefsGate: Deferred.makeUnsafe<void>(),
    restartStarted: Deferred.makeUnsafe<void>(),
    restartInterrupted: Deferred.makeUnsafe<void>(),
    restartCalls: 0,
    restartInterruptions: 0,
    refsDigest: "refs-a",
    listRefsFailure: null as string | null,
    pickerRefreshFails: false,
    refreshInputs: [] as Array<RefreshStatusInput>,
    cachedRefsPulls: new Map<
      string,
      Effect.Effect<ReadonlyArray<VcsListRefsResultType>, ClientStoryStepError>
    >(),
    cachedRefsHeadFibers: new Map<
      string,
      Fiber.Fiber<Option.Option<VcsListRefsResultType>, ClientStoryStepError>
    >(),
    listRefsAtoms: new Map<string, ReturnType<VcsAtoms["listRefs"]>>(),
    stackedActionInputs: [] as Array<GitRunStackedActionInputType>,
  };
});

type VcsBoxContext = Effect.Success<ReturnType<typeof makeBoxContext>>;

const boxStore = createHostStore("Vcs box", makeBoxContext);

const requireEntry = <T>(value: T | undefined, description: string): T => {
  if (value === undefined) throw new Error(description);
  return value;
};

const requireRuntime = (ctx: VcsBoxContext, box: HostRef) =>
  requireEntry(ctx.runtime, `Vcs box '${box.environmentId}' has not been opened yet`);

const requireRegistry = (ctx: VcsBoxContext, box: HostRef) =>
  requireEntry(
    requireRuntime(ctx, box).registry,
    `Vcs registry for '${box.environmentId}' is disposed`,
  );

const createAtomRegistry = (mode: "default" | "microtask") =>
  makeAtomRegistry(
    mode === "microtask"
      ? {
          scheduleTask: (task) => {
            let cancelled = false;
            queueMicrotask(() => {
              if (!cancelled) task();
            });
            return () => {
              cancelled = true;
            };
          },
        }
      : undefined,
  );

const flushMicrotasks = Effect.promise(() =>
  Promise.resolve()
    .then(() => Promise.resolve())
    .then(() => Promise.resolve()),
).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow));

const awaitSuccess = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  predicate: (value: A) => boolean = () => true,
) =>
  awaitAtom(
    registry,
    atom,
    (result) => AsyncResult.isSuccess(result) && predicate(result.value),
  ).pipe(Effect.map(AsyncResult.getOrThrow));

const runCommand = <W, A, E>(
  registry: AtomRegistry.AtomRegistry,
  command: { readonly run: (registry: AtomRegistry.AtomRegistry, input: W) => Effect.Effect<A, E> },
  input: W,
  expected: "success" | "failure" | "any" = "success",
) =>
  Effect.exit(command.run(registry, input)).pipe(
    Effect.map((exit) => {
      if (expected === "failure") expect(Exit.isFailure(exit)).toBe(true);
      else if (expected !== "any") expect(Exit.isSuccess(exit)).toBe(true);
    }),
  );

const followCachedRefsStream = (state: ClientStoryState, box: HostRef, cwd: string) =>
  state
    .registry()
    .followStream(box.environmentId, Stream.unwrap(makeCachedVcsRefsChanges({ cwd, limit: 100 })))
    .pipe(Stream.provideContext(state.runtimeContext()));

export const Vcs = {
  CACHED_REFS,
  LIVE_REFS,

  box(name: string, extra?: Partial<FakeHostOptions>): HostRef {
    return Host.define(`env-${name}`, {
      label: name,
      httpBaseUrl: `https://${name}.example.test`,
      ...extra,
    });
  },

  seedRefsCache(
    storage: InMemoryStorage,
    box: HostRef,
    cwd: string,
    refs: VcsListRefsResultType = CACHED_REFS,
  ) {
    storage.vcsRefsCache.set(vcsCacheKey(box.environmentId, cwd), refs);
  },

  snapshot(
    refName: string,
    remote: RemoteStatusInput | null = null,
    options?: { readonly omitFiles?: boolean },
  ): VcsStatusStreamEventType {
    return {
      _tag: "snapshot",
      local: statusLocal(refName, options?.omitFiles ?? true),
      remote: remote === null ? null : makeRemoteStatus(remote),
    };
  },

  remoteUpdated: (remote: RemoteStatusInput): VcsStatusStreamEventType => ({
    _tag: "remoteUpdated",
    remote: makeRemoteStatus(remote),
  }),

  transportActionId: (box: HostRef, cwd: string, actionId: string): string =>
    createVcsActionTransportId({ environmentId: box.environmentId, cwd }, actionId),

  open(box: HostRef, options: VcsOpenOptions = {}): StoryStep {
    return doStep(`open VCS runtime on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        yield* Client.registerBearer(box).run(state);
        yield* state.awaitState(
          box.environmentId,
          (s) => s.phase === "connected" && s.generation >= 1,
          "connected",
        );

        const atomRuntime = yield* makeAtomRuntime(state);
        const registry = yield* createAtomRegistry(options.registry ?? "default");
        const ctx = yield* boxStore.getOrCreate(state, box);
        ctx.runtime = {
          vcs: createVcsEnvironmentAtoms(atomRuntime),
          git: createGitEnvironmentAtoms(atomRuntime),
          actions: createVcsActionManager(atomRuntime),
          registry,
        };
        if (options.branchStream?.initialRef !== undefined) {
          ctx.branchCurrentRef = options.branchStream.initialRef;
        }
        if (options.refsServer?.initialDigest !== undefined) {
          ctx.refsDigest = options.refsServer.initialDigest;
        }
        if (options.refsServer?.listRefsFailure !== undefined) {
          ctx.listRefsFailure = options.refsServer.listRefsFailure;
        }
        if (options.refsServer?.gateLive !== true) {
          yield* Deferred.succeed(ctx.liveRefsGate, undefined);
        }

        const fakeHost = state.host(box);

        if (options.branchStream !== undefined) {
          const registerBranch = (
            method: typeof WS_METHODS.subscribeVcsBranch | typeof WS_METHODS.subscribeVcsStatus,
            encode: (refName: string) => unknown,
          ) =>
            recordRpcStream<string>(fakeHost, method, {
              encode,
              onSub: (sub) => {
                const refName = ctx.branchCurrentRef;
                ctx.branchMethods.push(method);
                ctx.branchSubs.push({ refName, sub });
                sub.send(refName);
              },
            });
          yield* registerBranch(WS_METHODS.subscribeVcsBranch, (refName) =>
            encodeVcsBranchStatus({ refName, isRepo: true }),
          );
          yield* registerBranch(WS_METHODS.subscribeVcsStatus, (refName) =>
            encodeVcsStatusStreamEvent(Vcs.snapshot(refName, null)),
          );
        }

        if (options.statusStream === true) {
          const recorder = yield* recordRpcStream<VcsStatusStreamEventType>(
            fakeHost,
            WS_METHODS.subscribeVcsStatus,
            {
              encode: encodeVcsStatusStreamEvent,
              onSub: (sub) => {
                const input = decodeVcsStatusSubscriptionInput(sub.request.payload);
                const channel = channelOf(input);
                ctx.statusSubscriptions.push(input);
                ctx.statusMaxLiveStreams = Math.max(
                  ctx.statusMaxLiveStreams,
                  recorder.activeCount(),
                );
                ctx.statusChannelSubs.set(channel, sub);
                const pending = ctx.statusPending[channel].splice(0);
                if (pending.length > 0 && sub.socket.readyState === FakeWebSocket.OPEN) {
                  sub.send(...pending);
                }
              },
            },
          );
          ctx.statusRecorder = recorder;
        }

        if (options.refsServer !== undefined) {
          const { restartCwd, pullFails } = options.refsServer;
          let failFirstList = options.refsServer.failFirstList;

          fakeHost.setRpcHandler(WS_METHODS.vcsListRefs, ({ socket, request, interrupted }) =>
            Effect.gen(function* () {
              const input = decodeVcsListRefsInput(request.payload);
              yield* Queue.offer(ctx.listRequests, input);
              if (failFirstList) {
                failFirstList = false;
                socket.sendExitFail(
                  request.id,
                  encodeGitCommandError(
                    new GitCommandError({
                      operation: "listRefs",
                      command: "git for-each-ref",
                      cwd: input.cwd,
                      detail: "failed to read refs",
                    }),
                  ),
                );
                return;
              }
              if (restartCwd !== undefined && input.cwd === restartCwd) {
                ctx.restartCalls += 1;
                if (ctx.restartCalls === 1) {
                  yield* Deferred.succeed(ctx.restartStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(interrupted)),
                    Effect.ensuring(
                      Effect.sync(() => {
                        ctx.restartInterruptions += 1;
                      }).pipe(Effect.andThen(Deferred.succeed(ctx.restartInterrupted, undefined))),
                    ),
                  );
                  return;
                }
                socket.sendExitSuccess(request.id, encodeVcsListRefsResult(LIVE_REFS));
                return;
              }
              if (ctx.listRefsFailure !== null) {
                socket.sendExitFail(
                  request.id,
                  encodeGitCommandError(
                    new GitCommandError({
                      operation: "listRefs",
                      command: "git for-each-ref",
                      cwd: input.cwd,
                      detail: ctx.listRefsFailure,
                    }),
                  ),
                );
                return;
              }
              yield* Effect.raceFirst(
                Deferred.await(interrupted),
                Deferred.await(ctx.liveRefsGate).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      socket.sendExitSuccess(request.id, encodeVcsListRefsResult(LIVE_REFS));
                    }),
                  ),
                ),
              );
            }),
          );

          if (pullFails === true) {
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
          }

          fakeHost.setRpcHandler(WS_METHODS.vcsRefreshStatus, ({ socket, request }) =>
            Effect.sync(() => {
              const input = decodeVcsRefreshStatusInput(request.payload);
              ctx.refreshInputs.push(input);
              if (input.localOnly && ctx.pickerRefreshFails) {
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
              socket.sendExitSuccess(
                request.id,
                encodeVcsRefreshStatusResponse(
                  input.omitResult
                    ? { omitted: true, refsDigest: ctx.refsDigest }
                    : { ...statusFull(), refsDigest: ctx.refsDigest },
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
        }

        if (options.stackedActions !== undefined) {
          const { cwd, action, outcomes } = options.stackedActions;
          const byTransportId = new Map<string, StackedActionOutcome>(
            Object.entries(outcomes).map(([actionId, outcome]) => [
              Vcs.transportActionId(box, cwd, actionId),
              outcome,
            ]),
          );
          fakeHost.setRpcHandler(WS_METHODS.gitRunStackedAction, ({ socket, request }) =>
            Effect.sync(() => {
              const input = decodeGitRunStackedActionInput(request.payload);
              ctx.stackedActionInputs.push(input);
              const outcome = byTransportId.get(input.actionId);
              if (outcome === "interrupt") {
                socket.sendExitInterrupt(request.id);
                return;
              }
              socket.sendChunk(request.id, [
                encodeGitActionProgressEvent(
                  outcome === "success"
                    ? {
                        kind: "action_finished",
                        actionId: input.actionId,
                        cwd,
                        action,
                        result: STACKED_ACTION_RESULT,
                      }
                    : {
                        kind: "action_failed",
                        actionId: input.actionId,
                        cwd,
                        action,
                        phase: outcome?.failPhase ?? "push",
                        message: outcome?.message ?? "stacked action failed",
                      },
                ),
              ]);
              socket.sendExitSuccess(request.id, null);
            }),
          );
        }
      }),
    );
  },

  disposeRegistry: (box: HostRef): StoryStep =>
    doStep(`dispose VCS atom registry on ${box.environmentId}`, (state) => {
      const ctx = boxStore.require(state, box);
      while (ctx.registryUnmounts.length > 0) ctx.registryUnmounts.pop()?.();
      ctx.statusUnmounts.clear();
      ctx.listRefsAtoms.clear();
      const runtime = requireRuntime(ctx, box);
      runtime.registry?.dispose();
      runtime.registry = undefined;
    }),

  setCapabilities: (
    box: HostRef,
    capabilities: FakeHost["descriptor"]["capabilities"],
  ): StoryStep =>
    doStep(`update host capabilities on ${box.environmentId}`, (state) => {
      const host = state.host(box);
      host.descriptor = { ...host.descriptor, capabilities };
    }),

  setBranchRef: (box: HostRef, refName: string): StoryStep =>
    doStep(`host ${box.environmentId} sets branch ref to ${refName}`, (state) => {
      boxStore.require(state, box).branchCurrentRef = refName;
    }),

  subscribeBranch: (
    box: HostRef,
    options: { readonly as: string; readonly cwd: string },
  ): StoryStep =>
    doStep(`subscribe branch '${options.as}' on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = boxStore.require(state, box);
        const atom = requireRuntime(ctx, box).vcs.branch({
          environmentId: box.environmentId,
          input: { cwd: options.cwd },
        });
        const pull = yield* Stream.toPull(
          AtomRegistry.toStreamResult(requireRegistry(ctx, box), atom),
        );
        ctx.branchPulls.set(options.as, pull.pipe(Effect.mapError(toStepError)));
      }),
    ),

  expectBranchPull: (
    box: HostRef,
    name: string,
    expected: ReadonlyArray<VcsBranchStatusType>,
  ): StoryStep =>
    expectStep(`branch subscriber '${name}' receives expected status`, (state) =>
      Effect.gen(function* () {
        const pull = requireEntry(
          boxStore.require(state, box).branchPulls.get(name),
          `No branch subscriber '${name}' on '${box.environmentId}'`,
        );
        expect(yield* pull).toEqual(expected);
      }),
    ),

  expectBranchMethods: (box: HostRef, expected: ReadonlyArray<string>): StoryStep =>
    expectStep(`branch subscription methods on ${box.environmentId}`, (state) => {
      expect(boxStore.require(state, box).branchMethods).toEqual(expected);
    }),

  expectBranchReleased: (box: HostRef, expectedRef: string): StoryStep =>
    expectStep(`branch stream '${expectedRef}' released on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const entry = requireEntry(
          boxStore.require(state, box).branchSubs.shift(),
          `No recorded branch subscription to release on '${box.environmentId}'`,
        );
        yield* Deferred.await(entry.sub.closed);
        expect(entry.refName).toBe(expectedRef);
      }),
    ),

  expectSameStatusAtom: (
    box: HostRef,
    first: VcsStatusSubscriptionInputType,
    second: VcsStatusSubscriptionInputType,
  ): StoryStep =>
    expectStep(`status atom identity matches on ${box.environmentId}`, (state) => {
      const { vcs } = requireRuntime(boxStore.require(state, box), box);
      expect(vcs.status({ environmentId: box.environmentId, input: second })).toBe(
        vcs.status({ environmentId: box.environmentId, input: first }),
      );
    }),

  mountStatus: (
    box: HostRef,
    name: string,
    input: VcsStatusSubscriptionInputType,
    options?: { readonly expectImmediateSuccess?: boolean },
  ): StoryStep =>
    doStep(`mount status atom '${name}' on ${box.environmentId}`, (state) => {
      const ctx = boxStore.require(state, box);
      const registry = requireRegistry(ctx, box);
      const atom = requireRuntime(ctx, box).vcs.status({ environmentId: box.environmentId, input });
      const unmount = registry.mount(atom);
      ctx.statusAtoms.set(name, atom);
      ctx.statusUnmounts.set(name, unmount);
      ctx.registryUnmounts.push(unmount);
      if (options?.expectImmediateSuccess === true) {
        expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true);
      }
    }),

  unmountStatus: (box: HostRef, ...names: ReadonlyArray<string>): StoryStep =>
    doStep(`unmount status atom(s) ${names.join(", ")} on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = boxStore.require(state, box);
        for (const name of names) {
          const unmount = requireEntry(
            ctx.statusUnmounts.get(name),
            `Status atom '${name}' is not mounted on '${box.environmentId}'`,
          );
          ctx.statusUnmounts.delete(name);
          unmount();
        }
        yield* flushMicrotasks;
      }),
    ),

  pushStatus: (box: HostRef, channel: StatusChannel, event: VcsStatusStreamEventType): StoryStep =>
    doStep(`push status event on '${channel}' (${box.environmentId})`, (state) =>
      Effect.gen(function* () {
        const ctx = boxStore.require(state, box);
        const sub = ctx.statusChannelSubs.get(channel);
        if (
          sub !== undefined &&
          !(yield* Deferred.isDone(sub.interrupted)) &&
          sub.socket.readyState === FakeWebSocket.OPEN
        ) {
          sub.send(event);
        } else {
          ctx.statusPending[channel].push(event);
        }
      }),
    ),

  expectStatus: (
    box: HostRef,
    name: string,
    match: Record<string, unknown>,
    options?: {
      readonly immediate?: boolean;
      readonly awaitRefName?: string;
      readonly awaitBehindCount?: number;
      readonly awaitPredicate?: (value: VcsStatusResult) => boolean;
    },
  ): StoryStep =>
    expectStep(`status '${name}' matches expected state`, (state) =>
      Effect.gen(function* () {
        const ctx = boxStore.require(state, box);
        const registry = requireRegistry(ctx, box);
        const atom = requireEntry(
          ctx.statusAtoms.get(name),
          `No status atom '${name}' registered on '${box.environmentId}'`,
        );
        if (options?.immediate === true) {
          const result = registry.get(atom);
          expect(AsyncResult.isSuccess(result)).toBe(true);
          if (Object.keys(match).length > 0)
            expect(AsyncResult.getOrThrow(result)).toMatchObject(match);
          return;
        }
        const predicate =
          options?.awaitPredicate ??
          ((v: VcsStatusResult) =>
            (options?.awaitRefName === undefined || v.refName === options.awaitRefName) &&
            (options?.awaitBehindCount === undefined ||
              v.behindCount === options.awaitBehindCount));
        expect(yield* awaitSuccess(registry, atom, predicate)).toMatchObject(match);
      }),
    ),

  expectStatusStream: (
    box: HostRef,
    expected: {
      readonly subscriptions?: ReadonlyArray<VcsStatusSubscriptionInputType>;
      readonly liveStreams?: number;
      readonly maxLiveStreams?: number;
    },
  ): StoryStep =>
    expectStep(`status stream counters on ${box.environmentId}`, (state) => {
      const ctx = boxStore.require(state, box);
      if (expected.subscriptions !== undefined) {
        expect(ctx.statusSubscriptions).toEqual(expected.subscriptions);
      }
      if (expected.liveStreams !== undefined) {
        expect(ctx.statusRecorder?.activeCount() ?? 0).toBe(expected.liveStreams);
      }
      if (expected.maxLiveStreams !== undefined) {
        expect(ctx.statusMaxLiveStreams).toBe(expected.maxLiveStreams);
      }
    }),

  followCachedRefs: (
    box: HostRef,
    options: { readonly as: string; readonly cwd: string },
  ): StoryStep =>
    doStep(`follow cached refs '${options.as}' for ${options.cwd}`, (state) =>
      Effect.gen(function* () {
        const pull = yield* Stream.toPull(followCachedRefsStream(state, box, options.cwd));
        boxStore
          .require(state, box)
          .cachedRefsPulls.set(options.as, pull.pipe(Effect.mapError(toStepError)));
      }),
    ),

  expectCachedRefsPull: (
    box: HostRef,
    name: string,
    expected: ReadonlyArray<VcsListRefsResultType>,
  ): StoryStep =>
    expectStep(`cached refs stream '${name}' yields expected refs`, (state) =>
      Effect.gen(function* () {
        const pull = requireEntry(
          boxStore.require(state, box).cachedRefsPulls.get(name),
          `No cached refs stream '${name}' on '${box.environmentId}'`,
        );
        expect(yield* pull).toEqual(expected);
      }),
    ),

  releaseLiveRefs: (box: HostRef): StoryStep =>
    doStep(`release live vcsListRefs gate on ${box.environmentId}`, (state) =>
      Deferred.succeed(boxStore.require(state, box).liveRefsGate, undefined).pipe(Effect.asVoid),
    ),

  expectListRefsRequest: (box: HostRef, expected: VcsListRefsInputType): StoryStep =>
    expectStep(`host ${box.environmentId} received vcsListRefs`, (state) =>
      Effect.gen(function* () {
        expect(yield* Queue.take(boxStore.require(state, box).listRequests)).toEqual(expected);
      }),
    ),

  mountListRefs: (box: HostRef, name: string, input: VcsListRefsInputType): StoryStep =>
    doStep(`mount listRefs '${name}' on ${box.environmentId}`, (state) => {
      const ctx = boxStore.require(state, box);
      const atom = requireRuntime(ctx, box).vcs.listRefs({
        environmentId: box.environmentId,
        input,
      });
      ctx.listRefsAtoms.set(name, atom);
      ctx.registryUnmounts.push(requireRegistry(ctx, box).mount(atom));
    }),

  expectListRefsFailure: (box: HostRef, name: string): StoryStep =>
    expectStep(`listRefs '${name}' shows the failure with its saved refs`, (state) =>
      Effect.gen(function* () {
        const ctx = boxStore.require(state, box);
        const atom = requireEntry(
          ctx.listRefsAtoms.get(name),
          `No listRefs atom '${name}' mounted on '${box.environmentId}'`,
        );
        const failure = yield* awaitAtom(requireRegistry(ctx, box), atom, AsyncResult.isFailure);
        expect(AsyncResult.getOrThrow(failure)).toEqual(CACHED_REFS);
      }),
    ),

  awaitListRefsSuccess: (box: HostRef, name: string, expected?: VcsListRefsResultType): StoryStep =>
    doStep(`await listRefs '${name}' success`, (state) =>
      Effect.gen(function* () {
        const ctx = boxStore.require(state, box);
        const atom = requireEntry(
          ctx.listRefsAtoms.get(name),
          `No listRefs atom '${name}' mounted on '${box.environmentId}'`,
        );
        const value = yield* awaitSuccess(requireRegistry(ctx, box), atom);
        if (expected !== undefined) expect(value).toEqual(expected);
      }),
    ),

  awaitListRefsFailure: (
    box: HostRef,
    name: string,
    options?: {
      readonly detailContains?: string;
      readonly previousRefs?: VcsListRefsResultType | null;
    },
  ): StoryStep =>
    expectStep(`await listRefs '${name}' failure`, (state) =>
      Effect.gen(function* () {
        const ctx = boxStore.require(state, box);
        const atom = requireEntry(
          ctx.listRefsAtoms.get(name),
          `No listRefs atom '${name}' mounted on '${box.environmentId}'`,
        );
        const result = yield* awaitAtom(requireRegistry(ctx, box), atom, AsyncResult.isFailure);
        expect(result._tag).toBe("Failure");
        if (result._tag !== "Failure") return;
        expect(result.waiting).toBe(false);
        if (options?.detailContains !== undefined) {
          const error = Cause.squash(result.cause);
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).toContain(options.detailContains);
        }
        if (options?.previousRefs !== undefined) {
          expect(AsyncResult.getOrElse(result, () => null)).toEqual(options.previousRefs);
        }
      }),
    ),

  invalidateRefs: (box: HostRef): StoryStep =>
    doStep(`invalidate VCS refs cache on ${box.environmentId}`, (state) => {
      invalidateVcsRefs(requireRegistry(boxStore.require(state, box), box), {
        environmentId: box.environmentId,
      });
    }),

  configureRefs: (
    box: HostRef,
    update: {
      readonly digest?: string;
      readonly listRefsFailure?: string | null;
      readonly pickerRefreshFails?: boolean;
      readonly cache?: { readonly cwd: string; readonly refs?: VcsListRefsResultType };
    },
  ): StoryStep =>
    doStep(`configure refs state on ${box.environmentId}`, (state) => {
      const ctx = boxStore.require(state, box);
      if (update.digest !== undefined) ctx.refsDigest = update.digest;
      if (update.listRefsFailure !== undefined) ctx.listRefsFailure = update.listRefsFailure;
      if (update.pickerRefreshFails !== undefined) {
        ctx.pickerRefreshFails = update.pickerRefreshFails;
      }
      if (update.cache !== undefined) {
        state.storage.vcsRefsCache.set(
          vcsCacheKey(box.environmentId, update.cache.cwd),
          update.cache.refs ?? CACHED_REFS,
        );
      }
    }),

  expectRefs: (
    box: HostRef,
    expected: {
      readonly revision?: number;
      readonly clears?: number;
      readonly cacheSize?: number;
      readonly cacheEntry?: {
        readonly cwd: string;
        readonly refs: VcsListRefsResultType | undefined;
      };
      readonly refreshInputs?: ReadonlyArray<RefreshStatusInput>;
    },
  ): StoryStep =>
    expectStep(`VCS refs state on ${box.environmentId}`, (state) => {
      const ctx = boxStore.require(state, box);
      if (expected.revision !== undefined) {
        expect(
          requireRegistry(ctx, box).get(vcsRefsCacheStateAtom({ environmentId: box.environmentId }))
            .revision,
        ).toBe(expected.revision);
      }
      if (expected.clears !== undefined) {
        expect(state.storage.counters.vcsRefsClears).toBe(expected.clears);
      }
      if (expected.cacheSize !== undefined) {
        expect(state.storage.vcsRefsCache.size).toBe(expected.cacheSize);
      }
      if (expected.cacheEntry !== undefined) {
        expect(
          state.storage.vcsRefsCache.get(vcsCacheKey(box.environmentId, expected.cacheEntry.cwd)),
        ).toEqual(expected.cacheEntry.refs);
      }
      if (expected.refreshInputs !== undefined) {
        expect(ctx.refreshInputs).toEqual(expected.refreshInputs);
      }
    }),

  startCachedRefsHead: (
    box: HostRef,
    options: { readonly as: string; readonly cwd: string },
  ): StoryStep =>
    doStep(`start cached refs head '${options.as}' for ${options.cwd}`, (state) =>
      Effect.gen(function* () {
        const fiber = yield* followCachedRefsStream(state, box, options.cwd).pipe(
          Stream.runHead,
          Effect.mapError(toStepError),
          Effect.forkScoped({ startImmediately: true }),
        );
        boxStore.require(state, box).cachedRefsHeadFibers.set(options.as, fiber);
      }),
    ),

  awaitRestartFetch: (
    box: HostRef,
    phase: "started" | "interrupted",
    options?: { readonly expectedInterruptions?: number },
  ): StoryStep =>
    doStep(`await restart vcsListRefs ${phase} on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = boxStore.require(state, box);
        yield* Deferred.await(phase === "started" ? ctx.restartStarted : ctx.restartInterrupted);
        if (options?.expectedInterruptions !== undefined) {
          expect(ctx.restartInterruptions).toBe(options.expectedInterruptions);
        }
      }),
    ),

  expectCachedRefsHead: (
    box: HostRef,
    name: string,
    expected: VcsListRefsResultType,
    options?: { readonly expectedCalls?: number },
  ): StoryStep =>
    expectStep(`cached refs head '${name}' resolves after reconnect`, (state) =>
      Effect.gen(function* () {
        const ctx = boxStore.require(state, box);
        const fiber = requireEntry(
          ctx.cachedRefsHeadFibers.get(name),
          `No cached refs head fiber '${name}' on '${box.environmentId}'`,
        );
        expect(Option.getOrThrow(yield* Fiber.join(fiber))).toEqual(expected);
        if (options?.expectedCalls !== undefined)
          expect(ctx.restartCalls).toBe(options.expectedCalls);
      }),
    ),

  run<K extends keyof VcsCommandInputMap>(
    box: HostRef,
    command: K,
    input: VcsCommandInputMap[K],
    options?: { readonly expect?: "success" | "failure" | "any" },
  ): StoryStep {
    return doStep(`run vcs.${command} for ${input.cwd}`, (state) => {
      const ctx = boxStore.require(state, box);
      const registry = requireRegistry(ctx, box);
      const { vcs, git } = requireRuntime(ctx, box);
      const environmentId = box.environmentId;
      const expected = options?.expect ?? "success";
      switch (command) {
        case "pull":
          return runCommand(
            registry,
            vcs.pull,
            { environmentId, input: input as VcsCommandInputMap["pull"] },
            expected,
          );
        case "refreshStatus": {
          const refreshInput = input as VcsCommandInputMap["refreshStatus"];
          return runCommand(
            registry,
            vcs.refreshStatus,
            {
              environmentId,
              input: refreshInput.omitResult
                ? { cwd: refreshInput.cwd, omitResult: true }
                : { cwd: refreshInput.cwd },
            },
            expected,
          );
        }
        case "refreshPicker":
          return runCommand(
            registry,
            vcs.refreshLocalStatusForPicker,
            { environmentId, input: input as VcsCommandInputMap["refreshPicker"] },
            expected,
          );
        case "preparePullRequestThread":
          return runCommand(
            registry,
            git.preparePullRequestThread,
            { environmentId, input: input as VcsCommandInputMap["preparePullRequestThread"] },
            expected,
          );
      }
    });
  },

  runStackedAction: (
    box: HostRef,
    options: {
      readonly cwd: string;
      readonly action: GitRunStackedActionInputType["action"];
      readonly actionId: string;
      readonly threadId?: ThreadId;
      readonly projectId?: ProjectId;
      readonly expectResult: "success" | "failure" | "interrupt";
      readonly expectActionState?: "empty" | Record<string, unknown>;
    },
  ): StoryStep =>
    doStep(`run stacked action '${options.actionId}' on ${options.cwd}`, (state) =>
      Effect.gen(function* () {
        const ctx = boxStore.require(state, box);
        const registry = requireRegistry(ctx, box);
        const { actions } = requireRuntime(ctx, box);
        const targetKey = { environmentId: box.environmentId, cwd: options.cwd };
        const result = yield* Effect.promise(() =>
          runAtomCommand(
            registry,
            actions.runStackedAction(targetKey),
            {
              actionId: options.actionId,
              action: options.action,
              ...(options.threadId === undefined ? {} : { threadId: options.threadId }),
              ...(options.projectId === undefined ? {} : { projectId: options.projectId }),
            },
            { reportFailure: false, reportDefect: false },
          ),
        );
        if (options.expectResult === "success") {
          expect(AsyncResult.isSuccess(result)).toBe(true);
        } else {
          expect(AsyncResult.isFailure(result)).toBe(true);
          if (options.expectResult === "interrupt" && AsyncResult.isFailure(result)) {
            expect(Cause.hasInterruptsOnly(result.cause)).toBe(true);
          }
        }
        if (options.expectActionState === "empty") {
          expect(registry.get(actions.stateAtom(targetKey))).toEqual(EMPTY_VCS_ACTION_STATE);
        } else if (options.expectActionState !== undefined) {
          expect(registry.get(actions.stateAtom(targetKey))).toMatchObject(
            options.expectActionState,
          );
        }
      }),
    ),

  expectStackedActionInputs: (
    box: HostRef,
    expected: ReadonlyArray<GitRunStackedActionInputType>,
  ): StoryStep =>
    expectStep(`recorded gitRunStackedAction inputs on ${box.environmentId}`, (state) => {
      expect(boxStore.require(state, box).stackedActionInputs).toEqual(expected);
    }),
};
