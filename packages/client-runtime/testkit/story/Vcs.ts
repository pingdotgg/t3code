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
  type VcsBranchStatus as VcsBranchStatusType,
  type VcsListRefsInput as VcsListRefsInputType,
  type VcsListRefsResult as VcsListRefsResultType,
  type VcsStatusLocalResult,
  type VcsStatusResult,
  type VcsStatusStreamEvent as VcsStatusStreamEventType,
  type VcsStatusSubscriptionInput as VcsStatusSubscriptionInputType,
} from "@t3tools/contracts";
import { expect } from "@effect/vitest";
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
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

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
  awaitAtom,
  type ClientStoryState,
  type HostRef,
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
    readonly initialDigest?: string;
    readonly pullFails?: boolean;
  };
  readonly stackedActions?: {
    readonly cwd: string;
    readonly action: GitRunStackedActionInputType["action"];
    readonly outcomes: Readonly<Record<string, StackedActionOutcome>>;
  };
}

type VcsAtoms = ReturnType<typeof createVcsEnvironmentAtoms>;
type GitAtoms = ReturnType<typeof createGitEnvironmentAtoms>;
type VcsActionManager = ReturnType<typeof createVcsActionManager>;
type RefreshStatusInput = ReturnType<typeof decodeVcsRefreshStatusInput>;
type BranchPull = Effect.Effect<ReadonlyArray<VcsBranchStatusType>, ClientStoryStepError>;
type RefsPull = Effect.Effect<ReadonlyArray<VcsListRefsResultType>, ClientStoryStepError>;
type StatusAtom = ReturnType<VcsAtoms["status"]>;
type ListRefsAtom = ReturnType<VcsAtoms["listRefs"]>;

const toStepError = (cause: unknown) =>
  new ClientStoryStepError({
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });

interface VcsBoxContext {
  readonly vcs: VcsAtoms;
  readonly git: GitAtoms;
  readonly actions: VcsActionManager;
  readonly registryMode: "default" | "microtask";
  registry: AtomRegistry.AtomRegistry | undefined;
  readonly registryUnmounts: Array<() => void>;

  // Branch stream tracking
  branchCurrentRef: string;
  readonly branchMethods: Array<string>;
  readonly branchReleased: Queue.Queue<string>;
  readonly branchPulls: Map<string, BranchPull>;

  // Status stream tracking
  readonly statusSubscriptions: Array<VcsStatusSubscriptionInputType>;
  statusLiveStreams: number;
  statusMaxLiveStreams: number;
  readonly statusQueues: Record<StatusChannel, Queue.Queue<VcsStatusStreamEventType>>;
  readonly statusAtoms: Map<string, StatusAtom>;
  readonly statusUnmounts: Map<string, () => void>;

  // Refs & commands tracking
  readonly listRequests: Queue.Queue<VcsListRefsInputType>;
  readonly liveRefsGate: Deferred.Deferred<void>;
  readonly restartStarted: Deferred.Deferred<void>;
  readonly restartInterrupted: Deferred.Deferred<void>;
  readonly restartCalls: Ref.Ref<number>;
  readonly restartInterruptions: Ref.Ref<number>;
  readonly refsDigest: Ref.Ref<string>;
  pickerRefreshFails: boolean;
  readonly refreshInputs: Array<RefreshStatusInput>;
  readonly cachedRefsPulls: Map<string, RefsPull>;
  readonly cachedRefsHeadFibers: Map<
    string,
    Fiber.Fiber<Option.Option<VcsListRefsResultType>, ClientStoryStepError>
  >;
  readonly listRefsAtoms: Map<string, ListRefsAtom>;

  // Stacked action tracking
  readonly stackedActionInputs: Array<GitRunStackedActionInputType>;
}

const storyVcsContexts = new WeakMap<ClientStoryState, Map<EnvironmentId, VcsBoxContext>>();

const getBoxMap = (state: ClientStoryState): Map<EnvironmentId, VcsBoxContext> => {
  let map = storyVcsContexts.get(state);
  if (map === undefined) {
    map = new Map();
    storyVcsContexts.set(state, map);
  }
  return map;
};

const requireBox = (state: ClientStoryState, box: HostRef): VcsBoxContext => {
  const ctx = getBoxMap(state).get(box.environmentId);
  if (ctx === undefined) {
    throw new Error(`Vcs box '${box.environmentId}' has not been opened in this story yet`);
  }
  return ctx;
};

const requireRegistry = (ctx: VcsBoxContext, box: HostRef): AtomRegistry.AtomRegistry => {
  if (ctx.registry === undefined) {
    throw new Error(
      `Vcs registry for '${box.environmentId}' is disposed. Call Vcs.freshRegistry(box) first.`,
    );
  }
  return ctx.registry;
};

const createAtomRegistry = Effect.fn("VcsStory.createAtomRegistry")(function* (
  mode: "default" | "microtask",
) {
  const registry =
    mode === "microtask"
      ? AtomRegistry.make({
          scheduleTask: (task) => {
            let cancelled = false;
            queueMicrotask(() => {
              if (!cancelled) task();
            });
            return () => {
              cancelled = true;
            };
          },
        })
      : AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  return registry;
});

const disposeBoxRegistry = (ctx: VcsBoxContext) => {
  while (ctx.registryUnmounts.length > 0) {
    const unmount = ctx.registryUnmounts.pop();
    unmount?.();
  }
  ctx.statusUnmounts.clear();
  ctx.listRefsAtoms.clear();
  if (ctx.registry !== undefined) {
    const reg = ctx.registry;
    ctx.registry = undefined;
    reg.dispose();
  }
};

const flushMicrotasks = Effect.promise(() =>
  Promise.resolve()
    .then(() => Promise.resolve())
    .then(() => Promise.resolve()),
).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow));

const waitSocketsReady = Effect.fn("VcsStory.waitSocketsReady")(function* (host: FakeHost) {
  for (const socket of host.sockets) {
    while (socket.readyState === FakeWebSocket.CONNECTING) {
      yield* Effect.yieldNow;
    }
  }
});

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

const runCommandExit = <W, A, E>(
  registry: AtomRegistry.AtomRegistry,
  command: {
    readonly run: (registry: AtomRegistry.AtomRegistry, input: W) => Effect.Effect<A, E>;
  },
  input: W,
): Effect.Effect<Exit.Exit<A, E>> => Effect.exit(command.run(registry, input));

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

  remoteUpdated(remote: RemoteStatusInput): VcsStatusStreamEventType {
    return {
      _tag: "remoteUpdated",
      remote: makeRemoteStatus(remote),
    };
  },

  transportActionId(box: HostRef, cwd: string, actionId: string): string {
    return createVcsActionTransportId({ environmentId: box.environmentId, cwd }, actionId);
  },

  open(box: HostRef, options: VcsOpenOptions = {}): StoryStep {
    return doStep(`open VCS runtime on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        yield* Client.registerBearer(box).run(state);
        yield* state.awaitState(
          box.environmentId,
          (s) => s.phase === "connected" && s.generation >= 1,
          "connected",
        );

        const clock = yield* Clock.Clock;
        const scheduler = yield* Scheduler.Scheduler;
        const atomRuntime = Atom.runtime(
          Layer.mergeAll(
            state.runtimeLayer(),
            Layer.succeed(Clock.Clock, clock),
            Layer.succeed(Scheduler.Scheduler, scheduler),
          ),
        );
        const registryMode = options.registry ?? "default";
        const registry = yield* createAtomRegistry(registryMode);

        const ctx: VcsBoxContext = {
          vcs: createVcsEnvironmentAtoms(atomRuntime),
          git: createGitEnvironmentAtoms(atomRuntime),
          actions: createVcsActionManager(atomRuntime),
          registryMode,
          registry,
          registryUnmounts: [],

          branchCurrentRef: options.branchStream?.initialRef ?? "main",
          branchMethods: [],
          branchReleased: yield* Queue.unbounded<string>(),
          branchPulls: new Map(),

          statusSubscriptions: [],
          statusLiveStreams: 0,
          statusMaxLiveStreams: 0,
          statusQueues: {
            local: yield* Queue.unbounded<VcsStatusStreamEventType>(),
            full: yield* Queue.unbounded<VcsStatusStreamEventType>(),
            fullFiles: yield* Queue.unbounded<VcsStatusStreamEventType>(),
          },
          statusAtoms: new Map(),
          statusUnmounts: new Map(),

          listRequests: yield* Queue.unbounded<VcsListRefsInputType>(),
          liveRefsGate: yield* Deferred.make<void>(),
          restartStarted: yield* Deferred.make<void>(),
          restartInterrupted: yield* Deferred.make<void>(),
          restartCalls: yield* Ref.make(0),
          restartInterruptions: yield* Ref.make(0),
          refsDigest: yield* Ref.make(options.refsServer?.initialDigest ?? "refs-a"),
          pickerRefreshFails: false,
          refreshInputs: [],
          cachedRefsPulls: new Map(),
          cachedRefsHeadFibers: new Map(),
          listRefsAtoms: new Map(),

          stackedActionInputs: [],
        };

        if (options.refsServer?.gateLive !== true) {
          yield* Deferred.succeed(ctx.liveRefsGate, undefined);
        }

        getBoxMap(state).set(box.environmentId, ctx);
        const fakeHost = state.host(box);

        if (options.branchStream !== undefined) {
          const registerBranchStream = (
            method: typeof WS_METHODS.subscribeVcsBranch | typeof WS_METHODS.subscribeVcsStatus,
            encode: (refName: string) => unknown,
          ) => {
            fakeHost.setRpcHandler(method, ({ socket, request, interrupted }) => {
              const refName = ctx.branchCurrentRef;
              return Effect.sync(() => {
                ctx.branchMethods.push(method);
                socket.sendChunk(request.id, [encode(refName)]);
              }).pipe(
                Effect.andThen(Deferred.await(interrupted)),
                Effect.ensuring(Queue.offer(ctx.branchReleased, refName)),
              );
            });
          };
          registerBranchStream(WS_METHODS.subscribeVcsBranch, (refName) =>
            encodeVcsBranchStatus({ refName, isRepo: true }),
          );
          registerBranchStream(WS_METHODS.subscribeVcsStatus, (refName) =>
            encodeVcsStatusStreamEvent(Vcs.snapshot(refName, null)),
          );
        }

        if (options.statusStream === true) {
          fakeHost.setRpcHandler(
            WS_METHODS.subscribeVcsStatus,
            ({ socket, request, interrupted }) =>
              Effect.acquireUseRelease(
                Effect.sync(() => {
                  const input = decodeVcsStatusSubscriptionInput(request.payload);
                  ctx.statusSubscriptions.push(input);
                  ctx.statusLiveStreams += 1;
                  ctx.statusMaxLiveStreams = Math.max(
                    ctx.statusMaxLiveStreams,
                    ctx.statusLiveStreams,
                  );
                  return input.includeRemote === false
                    ? ctx.statusQueues.local
                    : input.omitWorkingTreeFiles === false
                      ? ctx.statusQueues.fullFiles
                      : ctx.statusQueues.full;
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
                    ctx.statusLiveStreams -= 1;
                  }),
              ),
          );
        }

        if (options.refsServer !== undefined) {
          const { restartCwd, pullFails } = options.refsServer;

          fakeHost.setRpcHandler(WS_METHODS.vcsListRefs, ({ socket, request, interrupted }) =>
            Effect.gen(function* () {
              const input = decodeVcsListRefsInput(request.payload);
              yield* Queue.offer(ctx.listRequests, input);
              if (restartCwd !== undefined && input.cwd === restartCwd) {
                const count = yield* Ref.updateAndGet(ctx.restartCalls, (n) => n + 1);
                if (count === 1) {
                  yield* Deferred.succeed(ctx.restartStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(interrupted)),
                    Effect.ensuring(
                      Ref.update(ctx.restartInterruptions, (n) => n + 1).pipe(
                        Effect.andThen(Deferred.succeed(ctx.restartInterrupted, undefined)),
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
            Effect.gen(function* () {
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
              const digest = yield* Ref.get(ctx.refsDigest);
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
        }

        if (options.stackedActions !== undefined) {
          const { cwd, action, outcomes } = options.stackedActions;
          const byTransportId = new Map<string, StackedActionOutcome>();
          for (const [actionId, outcome] of Object.entries(outcomes)) {
            byTransportId.set(Vcs.transportActionId(box, cwd, actionId), outcome);
          }
          fakeHost.setRpcHandler(WS_METHODS.gitRunStackedAction, ({ socket, request }) =>
            Effect.sync(() => {
              const input = decodeGitRunStackedActionInput(request.payload);
              ctx.stackedActionInputs.push(input);
              const outcome = byTransportId.get(input.actionId);
              if (outcome === "success") {
                socket.sendChunk(request.id, [
                  encodeGitActionProgressEvent({
                    kind: "action_finished",
                    actionId: input.actionId,
                    cwd,
                    action,
                    result: STACKED_ACTION_RESULT,
                  }),
                ]);
                socket.sendExitSuccess(request.id, null);
                return;
              }
              if (outcome === "interrupt") {
                socket.sendExitInterrupt(request.id);
                return;
              }
              socket.sendChunk(request.id, [
                encodeGitActionProgressEvent({
                  kind: "action_failed",
                  actionId: input.actionId,
                  cwd,
                  action,
                  phase: outcome?.failPhase ?? "push",
                  message: outcome?.message ?? "stacked action failed",
                }),
              ]);
              socket.sendExitSuccess(request.id, null);
            }),
          );
        }
      }),
    );
  },

  disposeRegistry(box: HostRef): StoryStep {
    return doStep(`dispose VCS atom registry on ${box.environmentId}`, (state) => {
      disposeBoxRegistry(requireBox(state, box));
    });
  },

  freshRegistry(box: HostRef): StoryStep {
    return doStep(`start fresh VCS atom registry on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        disposeBoxRegistry(ctx);
        ctx.registry = yield* createAtomRegistry(ctx.registryMode);
      }),
    );
  },

  setCapabilities(box: HostRef, capabilities: FakeHost["descriptor"]["capabilities"]): StoryStep {
    return doStep(`update host capabilities on ${box.environmentId}`, (state) => {
      const host = state.host(box);
      host.descriptor = {
        ...host.descriptor,
        capabilities,
      };
    });
  },

  dropSockets(box: HostRef, code = 1012): StoryStep {
    return doStep(`drop sockets on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const host = state.host(box);
        yield* waitSocketsReady(host);
        host.dropSockets({ code });
      }),
    );
  },

  reconnect(
    box: HostRef,
    options: { readonly minGeneration: number; readonly backoffWait?: Duration.Input },
  ): StoryStep {
    return doStep(`reconnect ${box.environmentId} (gen >= ${options.minGeneration})`, (state) =>
      Effect.gen(function* () {
        const host = state.host(box);
        yield* waitSocketsReady(host);
        host.dropSockets({ code: 1012 });
        yield* state.awaitState(box.environmentId, (s) => s.phase === "backoff", "backoff");
        yield* TestClock.adjust(options.backoffWait ?? "2 seconds");
        yield* state.awaitState(
          box.environmentId,
          (s) => s.phase === "connected" && s.generation >= options.minGeneration,
          `connected gen >= ${options.minGeneration}`,
        );
      }),
    );
  },

  awaitReconnectAfterDrop(
    box: HostRef,
    options: { readonly minGeneration: number; readonly backoffWait?: Duration.Input },
  ): StoryStep {
    return doStep(
      `await reconnect on ${box.environmentId} (gen >= ${options.minGeneration})`,
      (state) =>
        Effect.gen(function* () {
          yield* state.awaitState(box.environmentId, (s) => s.phase === "backoff", "backoff");
          yield* TestClock.adjust(options.backoffWait ?? "2 seconds");
          yield* state.awaitState(
            box.environmentId,
            (s) => s.phase === "connected" && s.generation >= options.minGeneration,
            `connected gen >= ${options.minGeneration}`,
          );
        }),
    );
  },

  setBranchRef(box: HostRef, refName: string): StoryStep {
    return doStep(`host ${box.environmentId} sets branch ref to ${refName}`, (state) => {
      requireBox(state, box).branchCurrentRef = refName;
    });
  },

  subscribeBranch(box: HostRef, options: { readonly as: string; readonly cwd: string }): StoryStep {
    return doStep(`subscribe branch '${options.as}' on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const registry = requireRegistry(ctx, box);
        const atom = ctx.vcs.branch({
          environmentId: box.environmentId,
          input: { cwd: options.cwd },
        });
        const pull = yield* Stream.toPull(AtomRegistry.toStreamResult(registry, atom));
        ctx.branchPulls.set(options.as, pull.pipe(Effect.mapError(toStepError)));
      }),
    );
  },

  expectBranchPull(
    box: HostRef,
    name: string,
    expected: ReadonlyArray<VcsBranchStatusType>,
  ): StoryStep {
    return expectStep(`branch subscriber '${name}' receives expected status`, (state) =>
      Effect.gen(function* () {
        const pull = requireBox(state, box).branchPulls.get(name);
        if (pull === undefined) {
          throw new Error(`No branch subscriber '${name}' on '${box.environmentId}'`);
        }
        expect(yield* pull).toEqual(expected);
      }),
    );
  },

  expectBranchMethods(box: HostRef, expected: ReadonlyArray<string>): StoryStep {
    return expectStep(`branch subscription methods on ${box.environmentId}`, (state) => {
      expect(requireBox(state, box).branchMethods).toEqual(expected);
    });
  },

  expectBranchReleased(box: HostRef, expectedRef: string): StoryStep {
    return expectStep(`branch stream '${expectedRef}' released on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        expect(yield* Queue.take(requireBox(state, box).branchReleased)).toBe(expectedRef);
      }),
    );
  },

  expectSameStatusAtom(
    box: HostRef,
    first: VcsStatusSubscriptionInputType,
    second: VcsStatusSubscriptionInputType,
  ): StoryStep {
    return expectStep(`status atom identity matches on ${box.environmentId}`, (state) => {
      const ctx = requireBox(state, box);
      const atomA = ctx.vcs.status({ environmentId: box.environmentId, input: first });
      const atomB = ctx.vcs.status({ environmentId: box.environmentId, input: second });
      expect(atomB).toBe(atomA);
    });
  },

  mountStatus(
    box: HostRef,
    name: string,
    input: VcsStatusSubscriptionInputType,
    options?: { readonly expectImmediateSuccess?: boolean },
  ): StoryStep {
    return doStep(`mount status atom '${name}' on ${box.environmentId}`, (state) => {
      const ctx = requireBox(state, box);
      const registry = requireRegistry(ctx, box);
      const atom = ctx.vcs.status({ environmentId: box.environmentId, input });
      const unmount = registry.mount(atom);
      ctx.statusAtoms.set(name, atom);
      ctx.statusUnmounts.set(name, unmount);
      ctx.registryUnmounts.push(unmount);
      if (options?.expectImmediateSuccess === true) {
        expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true);
      }
    });
  },

  unmountStatus(box: HostRef, ...names: ReadonlyArray<string>): StoryStep {
    return doStep(`unmount status atom(s) ${names.join(", ")} on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        for (const name of names) {
          const unmount = ctx.statusUnmounts.get(name);
          if (unmount === undefined) {
            throw new Error(`Status atom '${name}' is not mounted on '${box.environmentId}'`);
          }
          ctx.statusUnmounts.delete(name);
          unmount();
        }
        yield* flushMicrotasks;
      }),
    );
  },

  pushStatus(box: HostRef, channel: StatusChannel, event: VcsStatusStreamEventType): StoryStep {
    return doStep(`push status event on '${channel}' (${box.environmentId})`, (state) =>
      Queue.offer(requireBox(state, box).statusQueues[channel], event).pipe(Effect.asVoid),
    );
  },

  expectStatus(
    box: HostRef,
    name: string,
    match: Record<string, unknown>,
    options?: {
      readonly awaitRefName?: string;
      readonly awaitBehindCount?: number;
      readonly awaitPredicate?: (value: VcsStatusResult) => boolean;
    },
  ): StoryStep {
    return expectStep(`status '${name}' matches expected state`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const registry = requireRegistry(ctx, box);
        const atom = ctx.statusAtoms.get(name);
        if (atom === undefined) {
          throw new Error(`No status atom '${name}' registered on '${box.environmentId}'`);
        }
        const predicate =
          options?.awaitPredicate ??
          ((v: VcsStatusResult) =>
            (options?.awaitRefName === undefined || v.refName === options.awaitRefName) &&
            (options?.awaitBehindCount === undefined ||
              v.behindCount === options.awaitBehindCount));
        const value = yield* awaitSuccess(registry, atom, predicate);
        expect(value).toMatchObject(match);
      }),
    );
  },

  expectStatusImmediateSuccess(box: HostRef, name: string): StoryStep {
    return expectStep(`status '${name}' already holds success value`, (state) => {
      const ctx = requireBox(state, box);
      const registry = requireRegistry(ctx, box);
      const atom = ctx.statusAtoms.get(name);
      if (atom === undefined) {
        throw new Error(`No status atom '${name}' registered on '${box.environmentId}'`);
      }
      expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true);
    });
  },

  expectStatusStream(
    box: HostRef,
    expected: {
      readonly subscriptions?: ReadonlyArray<VcsStatusSubscriptionInputType>;
      readonly liveStreams?: number;
      readonly maxLiveStreams?: number;
    },
  ): StoryStep {
    return expectStep(`status stream counters on ${box.environmentId}`, (state) => {
      const ctx = requireBox(state, box);
      if (expected.subscriptions !== undefined) {
        expect(ctx.statusSubscriptions).toEqual(expected.subscriptions);
      }
      if (expected.liveStreams !== undefined) {
        expect(ctx.statusLiveStreams).toBe(expected.liveStreams);
      }
      if (expected.maxLiveStreams !== undefined) {
        expect(ctx.statusMaxLiveStreams).toBe(expected.maxLiveStreams);
      }
    });
  },

  followCachedRefs(
    box: HostRef,
    options: { readonly as: string; readonly cwd: string },
  ): StoryStep {
    return doStep(`follow cached refs '${options.as}' for ${options.cwd}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const pull = yield* Stream.toPull(followCachedRefsStream(state, box, options.cwd));
        ctx.cachedRefsPulls.set(options.as, pull.pipe(Effect.mapError(toStepError)));
      }),
    );
  },

  expectCachedRefsPull(
    box: HostRef,
    name: string,
    expected: ReadonlyArray<VcsListRefsResultType>,
  ): StoryStep {
    return expectStep(`cached refs stream '${name}' yields expected refs`, (state) =>
      Effect.gen(function* () {
        const pull = requireBox(state, box).cachedRefsPulls.get(name);
        if (pull === undefined) {
          throw new Error(`No cached refs stream '${name}' on '${box.environmentId}'`);
        }
        expect(yield* pull).toEqual(expected);
      }),
    );
  },

  releaseLiveRefs(box: HostRef): StoryStep {
    return doStep(`release live vcsListRefs gate on ${box.environmentId}`, (state) =>
      Deferred.succeed(requireBox(state, box).liveRefsGate, undefined).pipe(Effect.asVoid),
    );
  },

  expectListRefsRequest(box: HostRef, expected: VcsListRefsInputType): StoryStep {
    return expectStep(`host ${box.environmentId} received vcsListRefs`, (state) =>
      Effect.gen(function* () {
        expect(yield* Queue.take(requireBox(state, box).listRequests)).toEqual(expected);
      }),
    );
  },

  expectRefsCacheEntry(
    box: HostRef,
    cwd: string,
    expected: VcsListRefsResultType | undefined,
  ): StoryStep {
    return expectStep(`refs disk cache entry for ${cwd}`, (state) => {
      expect(state.storage.vcsRefsCache.get(vcsCacheKey(box.environmentId, cwd))).toEqual(expected);
    });
  },

  writeRefsCache(box: HostRef, cwd: string, refs: VcsListRefsResultType = CACHED_REFS): StoryStep {
    return doStep(`seed refs disk cache for ${cwd}`, (state) => {
      state.storage.vcsRefsCache.set(vcsCacheKey(box.environmentId, cwd), refs);
    });
  },

  mountListRefs(box: HostRef, name: string, input: VcsListRefsInputType): StoryStep {
    return doStep(`mount listRefs '${name}' on ${box.environmentId}`, (state) => {
      const ctx = requireBox(state, box);
      const registry = requireRegistry(ctx, box);
      const atom = ctx.vcs.listRefs({ environmentId: box.environmentId, input });
      const unmount = registry.mount(atom);
      ctx.listRefsAtoms.set(name, atom);
      ctx.registryUnmounts.push(unmount);
    });
  },

  awaitListRefsSuccess(box: HostRef, name: string): StoryStep {
    return doStep(`await listRefs '${name}' success`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const registry = requireRegistry(ctx, box);
        const atom = ctx.listRefsAtoms.get(name);
        if (atom === undefined) {
          throw new Error(`No listRefs atom '${name}' mounted on '${box.environmentId}'`);
        }
        yield* awaitSuccess(registry, atom);
      }),
    );
  },

  invalidateRefs(box: HostRef): StoryStep {
    return doStep(`invalidate VCS refs cache on ${box.environmentId}`, (state) => {
      const ctx = requireBox(state, box);
      invalidateVcsRefs(requireRegistry(ctx, box), { environmentId: box.environmentId });
    });
  },

  expectRefsInvalidation(
    box: HostRef,
    expected: {
      readonly revision?: number;
      readonly clears?: number;
      readonly cacheSize?: number;
    },
  ): StoryStep {
    return expectStep(`VCS refs invalidation state on ${box.environmentId}`, (state) => {
      const ctx = requireBox(state, box);
      const registry = requireRegistry(ctx, box);
      const refsStateAtom = vcsRefsCacheStateAtom({ environmentId: box.environmentId });
      if (expected.revision !== undefined) {
        expect(registry.get(refsStateAtom).revision).toBe(expected.revision);
      }
      if (expected.clears !== undefined) {
        expect(state.storage.counters.vcsRefsClears).toBe(expected.clears);
      }
      if (expected.cacheSize !== undefined) {
        expect(state.storage.vcsRefsCache.size).toBe(expected.cacheSize);
      }
    });
  },

  startCachedRefsHead(
    box: HostRef,
    options: { readonly as: string; readonly cwd: string },
  ): StoryStep {
    return doStep(`start cached refs head '${options.as}' for ${options.cwd}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const fiber = yield* followCachedRefsStream(state, box, options.cwd).pipe(
          Stream.runHead,
          Effect.mapError(toStepError),
          Effect.forkScoped({ startImmediately: true }),
        );
        ctx.cachedRefsHeadFibers.set(options.as, fiber);
      }),
    );
  },

  awaitRestartFetchStarted(box: HostRef): StoryStep {
    return doStep(`await restart vcsListRefs started on ${box.environmentId}`, (state) =>
      Deferred.await(requireBox(state, box).restartStarted),
    );
  },

  awaitRestartFetchInterrupted(
    box: HostRef,
    options?: { readonly expectedInterruptions?: number },
  ): StoryStep {
    return expectStep(`restart vcsListRefs interrupted on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        yield* Deferred.await(ctx.restartInterrupted);
        if (options?.expectedInterruptions !== undefined) {
          expect(yield* Ref.get(ctx.restartInterruptions)).toBe(options.expectedInterruptions);
        }
      }),
    );
  },

  expectCachedRefsHead(
    box: HostRef,
    name: string,
    expected: VcsListRefsResultType,
    options?: { readonly expectedCalls?: number },
  ): StoryStep {
    return expectStep(`cached refs head '${name}' resolves after reconnect`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const fiber = ctx.cachedRefsHeadFibers.get(name);
        if (fiber === undefined) {
          throw new Error(`No cached refs head fiber '${name}' on '${box.environmentId}'`);
        }
        const value = Option.getOrThrow(yield* Fiber.join(fiber));
        expect(value).toEqual(expected);
        if (options?.expectedCalls !== undefined) {
          expect(yield* Ref.get(ctx.restartCalls)).toBe(options.expectedCalls);
        }
      }),
    );
  },

  setRefsDigest(box: HostRef, digest: string): StoryStep {
    return doStep(`set host refsDigest to '${digest}' on ${box.environmentId}`, (state) =>
      Ref.set(requireBox(state, box).refsDigest, digest),
    );
  },

  setPickerRefreshFails(box: HostRef, fails: boolean): StoryStep {
    return doStep(
      `set picker refresh ${fails ? "failing" : "succeeding"} on ${box.environmentId}`,
      (state) => {
        requireBox(state, box).pickerRefreshFails = fails;
      },
    );
  },

  runPull(
    box: HostRef,
    cwd: string,
    options?: { readonly expect?: "success" | "failure" | "any" },
  ): StoryStep {
    return doStep(`run vcs.pull for ${cwd}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const registry = requireRegistry(ctx, box);
        const exit = yield* runCommandExit(registry, ctx.vcs.pull, {
          environmentId: box.environmentId,
          input: { cwd },
        });
        if (options?.expect === "failure") {
          expect(Exit.isFailure(exit)).toBe(true);
        } else if (options?.expect === "success" || options?.expect === undefined) {
          expect(Exit.isSuccess(exit)).toBe(true);
        }
      }),
    );
  },

  runRefreshStatus(
    box: HostRef,
    input: { readonly cwd: string; readonly omitResult?: boolean },
    options?: { readonly expect?: "success" | "failure" },
  ): StoryStep {
    return doStep(
      `run vcs.refreshStatus for ${input.cwd}${input.omitResult ? " (omitResult)" : ""}`,
      (state) =>
        Effect.gen(function* () {
          const ctx = requireBox(state, box);
          const registry = requireRegistry(ctx, box);
          const payload = input.omitResult
            ? { cwd: input.cwd, omitResult: true }
            : { cwd: input.cwd };
          const exit = yield* runCommandExit(registry, ctx.vcs.refreshStatus, {
            environmentId: box.environmentId,
            input: payload,
          });
          if (options?.expect === "failure") {
            expect(Exit.isFailure(exit)).toBe(true);
          } else {
            expect(Exit.isSuccess(exit)).toBe(true);
          }
        }),
    );
  },

  runRefreshPicker(
    box: HostRef,
    cwd: string,
    options?: { readonly expect?: "success" | "failure" },
  ): StoryStep {
    return doStep(`run vcs.refreshLocalStatusForPicker for ${cwd}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const registry = requireRegistry(ctx, box);
        const exit = yield* runCommandExit(registry, ctx.vcs.refreshLocalStatusForPicker, {
          environmentId: box.environmentId,
          input: { cwd },
        });
        if (options?.expect === "failure") {
          expect(Exit.isFailure(exit)).toBe(true);
        } else {
          expect(Exit.isSuccess(exit)).toBe(true);
        }
      }),
    );
  },

  runPreparePullRequestThread(
    box: HostRef,
    input: {
      readonly cwd: string;
      readonly reference: string;
      readonly mode: "local" | "worktree";
    },
    options?: { readonly expect?: "success" | "failure" },
  ): StoryStep {
    return doStep(`run git.preparePullRequestThread for ${input.cwd}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const registry = requireRegistry(ctx, box);
        const exit = yield* runCommandExit(registry, ctx.git.preparePullRequestThread, {
          environmentId: box.environmentId,
          input,
        });
        if (options?.expect === "failure") {
          expect(Exit.isFailure(exit)).toBe(true);
        } else {
          expect(Exit.isSuccess(exit)).toBe(true);
        }
      }),
    );
  },

  expectRefreshInputs(box: HostRef, expected: ReadonlyArray<RefreshStatusInput>): StoryStep {
    return expectStep(`recorded vcsRefreshStatus inputs on ${box.environmentId}`, (state) => {
      expect(requireBox(state, box).refreshInputs).toEqual(expected);
    });
  },

  runStackedAction(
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
  ): StoryStep {
    return doStep(`run stacked action '${options.actionId}' on ${options.cwd}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const registry = requireRegistry(ctx, box);
        const targetKey = { environmentId: box.environmentId, cwd: options.cwd };
        const result = yield* Effect.promise(() =>
          runAtomCommand(
            registry,
            ctx.actions.runStackedAction(targetKey),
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
          expect(registry.get(ctx.actions.stateAtom(targetKey))).toEqual(EMPTY_VCS_ACTION_STATE);
        } else if (options.expectActionState !== undefined) {
          expect(registry.get(ctx.actions.stateAtom(targetKey))).toMatchObject(
            options.expectActionState,
          );
        }
      }),
    );
  },

  expectStackedActionInputs(
    box: HostRef,
    expected: ReadonlyArray<GitRunStackedActionInputType>,
  ): StoryStep {
    return expectStep(`recorded gitRunStackedAction inputs on ${box.environmentId}`, (state) => {
      expect(requireBox(state, box).stackedActionInputs).toEqual(expected);
    });
  },
};
