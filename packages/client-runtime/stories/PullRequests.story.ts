import {
  IssueLinkedThreadsResult,
  IssueTrackerKind,
  ORCHESTRATION_PROTOCOL_VERSION,
  ProjectId,
  PullRequestActivity,
  PullRequestChecks,
  PullRequestDetail,
  PullRequestLabelCandidateList,
  PullRequestLinkedThreadsResult,
  PullRequestListResult,
  PullRequestListStatsResult,
  PullRequestOperationError,
  PullRequestPreview,
  PullRequestRefreshSignal,
  PullRequestRoutingIdentityResult,
  PullRequestRoutingResult,
  PullRequestStack,
  PullRequestSummary,
  SourceControlProviderKind,
  WS_METHODS,
  type EnvironmentId,
  type PullRequestActionInput,
  type PullRequestListEntry,
  type PullRequestListInput,
  type PullRequestRefreshSignal as PullRequestRefreshSignalType,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  BearerConnectionCredential,
  SshConnectionProfile,
  SshConnectionRegistration,
} from "../src/connection/catalog.ts";
import { ConnectionTransientError, SshConnectionTarget } from "../src/connection/model.ts";
import * as ConnectionProfileStore from "../src/connection/profileStore.ts";
import {
  PullRequestRoutingPermissions,
  type PullRequestRoutingPermission,
} from "../src/connection/pullRequestRoutingPermissions.ts";
import type * as EnvironmentRegistry from "../src/connection/registry.ts";
import type * as EnvironmentSupervisor from "../src/connection/supervisor.ts";
import { RpcPermissionGuard } from "../src/rpc/client.ts";
import { createCommandPermissions } from "../src/state/commandPermissions.ts";
import { createIssueEnvironmentAtoms } from "../src/state/issues.ts";
import {
  applyPullRequestSummaryEdits,
  createLinkedPullRequestSummaryAtomFamily,
  createPullRequestEnvironmentAtoms,
  createPullRequestStackAtomFamily,
  editHeldPullRequestListEntries,
  heldPullRequestListEntriesAtom,
  pullRequestHostAnswer,
  pullRequestPendingEditsAtom,
  pullRequestPendingEditsFor,
  type PullRequestAnswerHandlers,
} from "../src/state/pullRequests.ts";
import { createPullRequestRouter } from "../src/state/pullRequestRouting.ts";
import { executeAtomQuery, queryPersistenceKey } from "../src/state/runtime.ts";
import { createEnvironmentSessionAtoms } from "../src/state/session.ts";
import { FakeWebSocket, type FakeHost, type HostRpcHandler } from "../testkit/FakeHost.ts";
import * as Story from "../testkit/story/Story.ts";

const encodeRoutingResult = Schema.encodeSync(PullRequestRoutingResult);
const encodeRoutingIdentity = Schema.encodeSync(PullRequestRoutingIdentityResult);
const encodeSummary = Schema.encodeSync(PullRequestSummary);
const encodeDetail = Schema.encodeSync(PullRequestDetail);
const encodePreview = Schema.encodeSync(PullRequestPreview);
const encodeListResult = Schema.encodeSync(PullRequestListResult);
const encodeListStatsResult = Schema.encodeSync(PullRequestListStatsResult);
const encodeActivity = Schema.encodeSync(PullRequestActivity);
const encodeChecks = Schema.encodeSync(Schema.NullOr(PullRequestChecks));
const encodeStack = Schema.encodeSync(Schema.NullOr(PullRequestStack));
const encodeLabelCandidates = Schema.encodeSync(PullRequestLabelCandidateList);
const encodeLinkedThreads = Schema.encodeSync(PullRequestLinkedThreadsResult);
const encodeIssueLinkedThreads = Schema.encodeSync(IssueLinkedThreadsResult);
const encodeRefreshSignal = Schema.encodeSync(PullRequestRefreshSignal);
const encodePrError = Schema.encodeSync(PullRequestOperationError);
const decodeJsonUnknown = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const ORIGIN_HOST = Story.Host.define("environment-1", {
  label: "Origin",
  httpBaseUrl: "https://origin.example.test",
});
const LOCAL_HOST = Story.Host.define("local-environment", {
  label: "Local",
  httpBaseUrl: "http://localhost:3773",
});
const LOCAL_ORIGIN_HOST = Story.Host.define("local-origin", {
  label: "Local origin",
  httpBaseUrl: "http://localhost:3774",
});

const ACTION_REFERENCE = {
  projectId: ProjectId.make("project-1"),
  host: "github.example.com",
  repository: "acme/web",
  number: 1,
};

const BASE_PR_FIELDS = {
  projectId: ACTION_REFERENCE.projectId,
  repository: ACTION_REFERENCE.repository,
  number: ACTION_REFERENCE.number,
  title: "Ship it",
  url: "https://github.example.com/acme/web/pull/1",
  state: "open" as const,
  isDraft: false,
  updatedAt: "2026-10-27T09:00:00Z",
  observedAt: 100,
};

const makeRoutingResult = (
  overrides: Partial<PullRequestRoutingResult> = {},
): PullRequestRoutingResult => ({
  host: "github.com",
  provider: SourceControlProviderKind.make("github"),
  viewer: "maria-rcks",
  accountId: "123",
  projectTitle: "source project",
  workspaceRoot: "/srv/source/repo",
  ...overrides,
});

const makeRoutingIdentity = (
  overrides: Partial<PullRequestRoutingIdentityResult> = {},
): PullRequestRoutingIdentityResult => ({
  host: "github.com",
  provider: SourceControlProviderKind.make("github"),
  viewer: "maria-rcks",
  accountId: "123",
  ...overrides,
});

const makeSummary = (overrides: Partial<PullRequestSummary> = {}): PullRequestSummary => ({
  provider: SourceControlProviderKind.make("github"),
  ...BASE_PR_FIELDS,
  headBranch: "feature",
  baseBranch: "main",
  ...overrides,
});

const makeDetail = (overrides: Partial<PullRequestDetail> = {}): PullRequestDetail => ({
  provider: SourceControlProviderKind.make("github"),
  capabilities: {
    diff: true,
    comment: true,
    actions: ["merge", "close", "reopen", "ready", "draft"],
    mergeMethods: ["merge", "squash", "rebase"],
    search: true,
    review: {
      inlineComment: true,
      reply: true,
      resolve: true,
      verdicts: ["comment", "approve", "request-changes"],
    },
    reviewers: { request: true, listCandidates: true },
    labels: true,
    stackActions: false,
  },
  viewerPermissions: {
    actions: ["merge", "close", "reopen", "ready", "draft"],
    comment: true,
    resolve: true,
    verdicts: ["comment", "approve", "request-changes"],
    requestReviewers: true,
    labels: true,
  },
  ...BASE_PR_FIELDS,
  projectTitle: "Web",
  workspaceRoot: "/srv/source/repo",
  body: "Initial body",
  author: null,
  mergeability: "unknown",
  additions: 0,
  deletions: 0,
  changedFiles: 1,
  headBranch: "feature",
  baseBranch: "main",
  createdAt: "2026-10-27T08:00:00Z",
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [],
  mergeCapabilities: { merge: true, squash: true, rebase: true },
  ...overrides,
});

const makePreview = (overrides: Partial<PullRequestPreview> = {}): PullRequestPreview => ({
  ...BASE_PR_FIELDS,
  author: null,
  createdAt: "2026-10-27T08:00:00Z",
  ...overrides,
});

const makeListEntry = (overrides: Partial<PullRequestListEntry> = {}): PullRequestListEntry => ({
  provider: SourceControlProviderKind.make("github"),
  host: ACTION_REFERENCE.host,
  ...BASE_PR_FIELDS,
  projectTitle: "Web",
  author: null,
  headBranch: "feature",
  baseBranch: "main",
  mergeability: "unknown",
  additions: 0,
  deletions: 0,
  createdAt: "2026-10-27T08:00:00Z",
  viewerReviewRequested: false,
  labels: [],
  ...overrides,
});

const makeListResult = (entries: ReadonlyArray<PullRequestListEntry>): PullRequestListResult => ({
  entries: [...entries],
  viewers: {},
  providers: [],
  errors: [],
  truncated: false,
  nextCursors: {},
});

const makeActivity = (overrides: Partial<PullRequestActivity> = {}): PullRequestActivity => ({
  comments: [],
  commentCount: 0,
  commentsTruncated: false,
  reviewThreads: [],
  commits: [],
  reactions: [],
  ...overrides,
});

const makeStack = (overrides: Partial<PullRequestStack> = {}): PullRequestStack => ({
  id: "stack-1",
  number: 1,
  url: "https://github.example.com/acme/web/pull/1",
  base: "main",
  layers: [{ number: 1, headBranch: "feature", state: "open" }],
  ...overrides,
});

const ACTION_REPLY: PullRequestSummary = makeSummary({
  state: "merged",
  isDraft: false,
  updatedAt: "2026-10-27T10:00:00Z",
  observedAt: 200,
});

const turnSignal = (
  revision: number,
  projectId: ProjectId,
  host: string,
  repository: string,
): PullRequestRefreshSignalType => ({
  revision,
  scope: { projectId, projectIds: [projectId], repositories: [{ host, repository }] },
  reason: "turn",
});

const replyOk =
  (fn: (payload: unknown) => unknown): HostRpcHandler =>
  ({ socket, request }) =>
    Effect.sync(() => {
      socket.sendExitSuccess(request.id, fn(request.payload));
    });

const holdUntilInterrupted: HostRpcHandler = ({ interrupted }) =>
  Deferred.await(interrupted).pipe(Effect.ensuring(Effect.void));

const valueOf = <A>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, unknown>>,
): A => Option.getOrThrow(AsyncResult.value(registry.get(atom)));

const yieldTurns = (turns = 4) =>
  Effect.forEach(Array.from({ length: turns }), () => Effect.yieldNow, { discard: true });

const mountAndLoad = Effect.fn("PullRequestStory.mountAndLoad")(function* (
  registry: AtomRegistry.AtomRegistry,
  atoms: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>>,
) {
  for (const atom of atoms) {
    registry.mount(atom);
    yield* Effect.promise(() => executeAtomQuery(registry, atom));
  }
});

const makePullRequestAtoms = Effect.fn("PullRequestStory.makePullRequestAtoms")(function* (
  state: Story.ClientStoryState,
  onAnswer: PullRequestAnswerHandlers = {},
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
  const atoms = createPullRequestEnvironmentAtoms(atomRuntime, onAnswer);
  return { atomRuntime, atoms };
});

const setRoutingPermission = Effect.fn("PullRequestStory.setRoutingPermission")(function* (
  state: Story.ClientStoryState,
  environmentId: EnvironmentId,
  permission: PullRequestRoutingPermission,
) {
  const entries = yield* SubscriptionRef.get(state.registry().entries);
  const entry = entries.get(environmentId);
  if (entry === undefined) throw new Error(`Environment '${environmentId}' is not registered`);
  const permissions = yield* PullRequestRoutingPermissions.pipe(
    Effect.provide(state.runtimeContext()),
  );
  yield* permissions.set(entry, permission);
});

const runRoutedOn = <A, E>(
  state: Story.ClientStoryState,
  atomRuntime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry, never>,
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  effect: Effect.Effect<
    A,
    E,
    EnvironmentRegistry.EnvironmentRegistry | EnvironmentSupervisor.EnvironmentSupervisor
  >,
  options?: { readonly omitProfileStore?: boolean },
): Effect.Effect<A, E | EnvironmentRegistry.EnvironmentNotRegisteredError> => {
  const executed = state.registry().run(
    environmentId,
    effect.pipe(
      Effect.provideService(RpcPermissionGuard, {
        authorize: (id, method, payload) =>
          createCommandPermissions(atomRuntime, method).authorize(registry, id, payload),
      }),
    ),
  );
  if (options?.omitProfileStore === true) {
    return executed.pipe(
      Effect.updateContext((ctx: Context.Context<EnvironmentRegistry.EnvironmentRegistry>) =>
        Context.omit(ConnectionProfileStore.ConnectionProfileStore)(ctx),
      ),
      Effect.provide(state.runtimeContext()),
    );
  }
  return executed.pipe(Effect.provide(state.runtimeContext()));
};

const installSilentRefreshStream = (host: FakeHost) => {
  host.setRpcHandler(WS_METHODS.pullRequestsSubscribeRefreshes, holdUntilInterrupted);
};

interface StreamHub<Item> {
  readonly subscribedInputs: Array<unknown>;
  readonly subscriptionCount: () => number;
  readonly awaitSubscription: (minCount?: number) => Effect.Effect<void>;
  readonly push: (item: Item) => void;
}

const installStreamHub = <Item>(
  host: FakeHost,
  method: string,
  encode: (item: Item) => unknown,
): StreamHub<Item> => {
  const subscribedInputs: Array<unknown> = [];
  const active = new Map<FakeWebSocket, Set<string | number>>();
  const waiters: Array<{ readonly minCount: number; readonly ready: Deferred.Deferred<void> }> = [];
  let subscriptions = 0;

  host.setRpcHandler(method, ({ socket, request, interrupted }) => {
    subscriptions += 1;
    subscribedInputs.push(request.payload);
    let reqIds = active.get(socket);
    if (reqIds === undefined) {
      reqIds = new Set();
      active.set(socket, reqIds);
    }
    reqIds.add(request.id);
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index]!;
      if (subscriptions >= waiter.minCount) {
        Deferred.doneUnsafe(waiter.ready, Exit.void);
        waiters.splice(index, 1);
      }
    }
    return Deferred.await(interrupted).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          active.get(socket)?.delete(request.id);
          if (active.get(socket)?.size === 0) active.delete(socket);
        }),
      ),
    );
  });

  return {
    subscribedInputs,
    subscriptionCount: () => subscriptions,
    awaitSubscription: (minCount = 1) =>
      Effect.suspend(() => {
        if (subscriptions >= minCount) return Effect.void;
        const ready = Deferred.makeUnsafe<void>();
        waiters.push({ minCount, ready });
        return Deferred.await(ready);
      }),
    push: (item) => {
      const encoded = encode(item);
      for (const [socket, reqIds] of active) {
        if (socket.readyState !== FakeWebSocket.OPEN) continue;
        for (const reqId of reqIds) socket.sendChunk(reqId, [encoded]);
      }
    },
  };
};

const installRefreshStreamHub = (host: FakeHost) =>
  installStreamHub(host, WS_METHODS.pullRequestsSubscribeRefreshes, encodeRefreshSignal);

const makeRefreshStreamDriver = (
  hub: StreamHub<PullRequestRefreshSignalType>,
  registry: AtomRegistry.AtomRegistry,
  refreshesAtom: Atom.Atom<AsyncResult.AsyncResult<number, unknown>>,
) => {
  const flushRegistry = Effect.callback<void>((resume) => {
    registry.schedulerAsync.makeDispatcher().scheduleTask(() => resume(Effect.void), 0);
  });
  return (
    signal: PullRequestRefreshSignalType,
    expectedRevision: number,
    mountedAtoms: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>>,
  ) =>
    Effect.gen(function* () {
      hub.push(signal);
      yield* Story.awaitAtom(
        registry,
        refreshesAtom,
        (result) => AsyncResult.getOrElse(result, () => 0) >= expectedRevision,
      );
      yield* flushRegistry;
      for (const atom of mountedAtoms) {
        yield* Story.awaitAtomSettled(registry, atom);
      }
    });
};

describe("Spec: Pull Requests Routing, Mutations, Optimistic State, Persistence, and Scoped Refreshes", () => {
  describe("cross-environment routing, permissions, and SSH profile verification", () => {
    it.effect(
      "routes across environments with local preference, fallbacks, mid-probe revocation, and scope denial",
      () => {
        let localAccountId = "123";
        let oldOrigin = false;
        let oldAlternate = false;
        let ambiguous = false;
        let stalls = false;
        let switchedAccount = false;
        let pauseMidProbe = false;
        let invalidationStalled = Deferred.makeUnsafe<void>();
        let midProbeArrived = Deferred.makeUnsafe<void>();
        let midProbeRelease = Deferred.makeUnsafe<void>();

        const calls: Array<string> = [];
        const inputs: Array<unknown> = [];
        const localIdentityInputs: Array<unknown> = [];
        const summaryAllowStale: Array<boolean | undefined> = [];

        const runActionFailure = new PullRequestOperationError({
          operation: "runAction",
          detail: "connection lost after dispatch",
        });
        const routeIdentityFailure = new PullRequestOperationError({
          operation: "routeIdentity",
          detail: "connection lost after dispatch",
        });

        const wireHost = (host: FakeHost, role: "origin" | "local" | "localOrigin") => {
          const isAlternate = role === "local";
          host.setRpcHandler(
            isAlternate ? WS_METHODS.pullRequestsRoutingIdentity : WS_METHODS.pullRequestsRouting,
            ({ socket, request }) =>
              Effect.gen(function* () {
                if (isAlternate) localIdentityInputs.push(request.payload);
                calls.push(`${role}:identity`);
                if (isAlternate && pauseMidProbe) {
                  yield* Deferred.succeed(midProbeArrived, undefined);
                  yield* Deferred.await(midProbeRelease);
                }
                if ((!isAlternate && oldOrigin) || (isAlternate && oldAlternate)) {
                  socket.sendExitDie(
                    request.id,
                    `Unknown request tag: ${WS_METHODS.pullRequestsRouting}`,
                  );
                  return;
                }
                socket.sendExitSuccess(
                  request.id,
                  isAlternate
                    ? encodeRoutingIdentity(makeRoutingIdentity({ accountId: localAccountId }))
                    : encodeRoutingResult(makeRoutingResult({ accountId: "123" })),
                );
              }),
          );
          host.setRpcHandler(WS_METHODS.pullRequestsRunAction, ({ socket, request }) =>
            Effect.sync(() => {
              calls.push(`${role}:mutation`);
              inputs.push(request.payload);
              const payload = request.payload as { expectedAccountId?: string };
              if (
                role === "localOrigin" &&
                switchedAccount &&
                payload.expectedAccountId === "123"
              ) {
                socket.sendExitFail(request.id, encodePrError(routeIdentityFailure));
                return;
              }
              if (isAlternate && ambiguous) {
                socket.sendExitFail(request.id, encodePrError(runActionFailure));
                return;
              }
              socket.sendExitSuccess(request.id, null);
            }),
          );
          host.setRpcHandler(WS_METHODS.pullRequestsSummary, ({ socket, request }) =>
            Effect.sync(() => {
              calls.push(`${role}:read`);
              summaryAllowStale.push((request.payload as { allowStale?: boolean }).allowStale);
              if (isAlternate) {
                socket.sendExitFail(request.id, encodePrError(runActionFailure));
                return;
              }
              socket.sendExitSuccess(request.id, encodeSummary(makeSummary({ number: 7 })));
            }),
          );
          host.setRpcHandler(
            WS_METHODS.pullRequestsInvalidate,
            ({ socket, request, interrupted }) =>
              Effect.gen(function* () {
                calls.push(`${role}:invalidate`);
                if (role === "origin" && stalls) {
                  yield* Deferred.succeed(invalidationStalled, undefined);
                  yield* Deferred.await(interrupted).pipe(Effect.ensuring(Effect.void));
                  return;
                }
                socket.sendExitSuccess(request.id, null);
              }),
          );
        };

        const input = {
          projectId: ProjectId.make("project-1"),
          host: "github.com",
          repository: "acme/web",
          number: 7,
          action: "merge" as const,
        };
        const resetTraces = () => {
          calls.length = 0;
          inputs.length = 0;
          localIdentityInputs.length = 0;
          summaryAllowStale.length = 0;
        };

        const story = Story.make({
          name: "pr-routing-journey",
          hosts: [ORIGIN_HOST, LOCAL_HOST, LOCAL_ORIGIN_HOST],
        });

        return story(
          Story.Host.configure(ORIGIN_HOST, "install origin handlers", (host) =>
            wireHost(host, "origin"),
          ),
          Story.Host.configure(LOCAL_HOST, "install local alternate handlers", (host) =>
            wireHost(host, "local"),
          ),
          Story.Host.configure(LOCAL_ORIGIN_HOST, "install local origin handlers", (host) =>
            wireHost(host, "localOrigin"),
          ),
          Story.Client.registerBearer(ORIGIN_HOST),
          Story.Client.awaitConnected(ORIGIN_HOST),
          Story.do("single environment keeps mutations free of identity lookups", (state) =>
            Effect.gen(function* () {
              yield* setRoutingPermission(state, ORIGIN_HOST.environmentId, "read-write");
              const { atomRuntime } = yield* makePullRequestAtoms(state);
              const registry = yield* Story.atomRegistry();

              const result = yield* runRoutedOn(
                state,
                atomRuntime,
                registry,
                ORIGIN_HOST.environmentId,
                createPullRequestRouter()(WS_METHODS.pullRequestsRunAction, input),
              ).pipe(Effect.result);
              expect(result._tag).toBe("Success");
              expect(calls.filter((call) => !call.endsWith(":invalidate"))).toEqual([
                "origin:mutation",
              ]);
            }),
          ),
          Story.Client.registerBearer(LOCAL_HOST),
          Story.Client.awaitConnected(LOCAL_HOST),
          Story.do(
            "exercise 2-host routing, fallbacks, stalls, and mid-probe revocations",
            (state) =>
              Effect.gen(function* () {
                yield* setRoutingPermission(state, LOCAL_HOST.environmentId, "read-write");
                const { atomRuntime } = yield* makePullRequestAtoms(state);
                const registry = yield* Story.atomRegistry();
                const runMutation = (envId = ORIGIN_HOST.environmentId) =>
                  runRoutedOn(
                    state,
                    atomRuntime,
                    registry,
                    envId,
                    createPullRequestRouter()(WS_METHODS.pullRequestsRunAction, input),
                  ).pipe(Effect.result);

                // Local alternate preference + expectedAccountId + origin invalidation.
                resetTraces();
                expect((yield* runMutation())._tag).toBe("Success");
                expect(localIdentityInputs).toEqual([{ host: "github.com" }]);
                expect(calls.filter((call) => call.endsWith(":mutation"))).toEqual([
                  "local:mutation",
                ]);
                expect(calls).toContain("origin:invalidate");
                expect(inputs).toEqual([{ ...input, expectedAccountId: "123" }]);

                // Account mismatch falls back to origin before dispatch.
                resetTraces();
                localAccountId = "456";
                expect((yield* runMutation())._tag).toBe("Success");
                expect(calls.filter((call) => call.endsWith(":mutation"))).toEqual([
                  "origin:mutation",
                ]);
                localAccountId = "123";

                // Old origin and old alternate `Unknown request tag` fallbacks.
                for (const mode of ["oldOrigin", "oldAlternate"] as const) {
                  resetTraces();
                  oldOrigin = mode === "oldOrigin";
                  oldAlternate = mode === "oldAlternate";
                  expect((yield* runMutation())._tag).toBe("Success");
                  expect(calls.filter((call) => call.endsWith(":mutation"))).toEqual([
                    "origin:mutation",
                  ]);
                }
                oldOrigin = false;
                oldAlternate = false;

                // Ambiguous mutation failure on local alternate is never retried on origin.
                resetTraces();
                ambiguous = true;
                expect(yield* runMutation()).toMatchObject({
                  _tag: "Failure",
                  failure: runActionFailure,
                });
                expect(calls.filter((call) => call.endsWith(":mutation"))).toEqual([
                  "local:mutation",
                ]);
                ambiguous = false;

                // Stalled origin invalidation still returns mutation success after timeout.
                resetTraces();
                stalls = true;
                invalidationStalled = Deferred.makeUnsafe<void>();
                const stalledFiber = yield* Effect.forkChild(runMutation());
                yield* Deferred.await(invalidationStalled);
                yield* TestClock.adjust("1 second");
                yield* Effect.yieldNow;
                expect((yield* Fiber.join(stalledFiber))._tag).toBe("Success");
                expect(calls.filter((call) => call.endsWith(":mutation"))).toEqual([
                  "local:mutation",
                ]);
                expect(calls).toContain("origin:invalidate");
                stalls = false;

                // Mid-probe permission revocation and mid-probe disable both fall back to origin.
                for (const action of ["revoke", "disable"] as const) {
                  resetTraces();
                  pauseMidProbe = true;
                  midProbeArrived = Deferred.makeUnsafe<void>();
                  midProbeRelease = Deferred.makeUnsafe<void>();
                  const fiber = yield* Effect.forkChild(runMutation());
                  yield* Deferred.await(midProbeArrived);
                  if (action === "revoke") {
                    yield* setRoutingPermission(state, LOCAL_HOST.environmentId, "off");
                  } else {
                    yield* state.registry().setEnabled(LOCAL_HOST.environmentId, false);
                  }
                  yield* Deferred.succeed(midProbeRelease, undefined);
                  expect((yield* Fiber.join(fiber))._tag).toBe("Success");
                  expect(calls.filter((call) => call.endsWith(":mutation"))).toEqual([
                    "origin:mutation",
                  ]);
                  pauseMidProbe = false;
                  if (action === "revoke") {
                    yield* setRoutingPermission(state, LOCAL_HOST.environmentId, "read-write");
                  }
                }

                yield* state.registry().setEnabled(LOCAL_HOST.environmentId, true);
                yield* state.awaitState(
                  LOCAL_HOST.environmentId,
                  (connectionState) => connectionState.phase === "connected",
                  "local re-enabled",
                );

                // Routed write is denied when only the origin has source-control:write scope.
                state.host(LOCAL_HOST).setGrantedScopes([]);
                resetTraces();
                const freshRegistry = yield* Story.atomRegistry();
                const authError = yield* runRoutedOn(
                  state,
                  atomRuntime,
                  freshRegistry,
                  ORIGIN_HOST.environmentId,
                  createPullRequestRouter()(WS_METHODS.pullRequestsRunAction, input),
                ).pipe(Effect.flip);
                expect(authError._tag).toBe("EnvironmentAuthorizationError");
                expect(calls.filter((call) => call.endsWith(":mutation"))).toEqual([]);
                expect(
                  state
                    .host(LOCAL_HOST)
                    .httpRequests.some((req) => req.pathname === "/api/auth/session"),
                ).toBe(true);

                // Disable remote origin before exercising local-origin + local-alternate routing.
                yield* state.registry().setEnabled(ORIGIN_HOST.environmentId, false);
              }),
          ),
          Story.Client.registerBearer(LOCAL_ORIGIN_HOST),
          Story.Client.awaitConnected(LOCAL_ORIGIN_HOST),
          Story.do(
            "verify local-origin fast path, local-ahead-of-local, and account rejection",
            (state) =>
              Effect.gen(function* () {
                yield* setRoutingPermission(state, LOCAL_ORIGIN_HOST.environmentId, "read-write");
                const { atomRuntime } = yield* makePullRequestAtoms(state);
                const registry = yield* Story.atomRegistry();

                // Fast local source read skips alternate identities with allowStale=false.
                resetTraces();
                const readResult = yield* runRoutedOn(
                  state,
                  atomRuntime,
                  registry,
                  LOCAL_ORIGIN_HOST.environmentId,
                  createPullRequestRouter()(WS_METHODS.pullRequestsSummary, input),
                );
                expect(readResult.number).toBe(7);
                expect(summaryAllowStale).toEqual([false]);
                expect(calls).toEqual(["localOrigin:read"]);

                // Local origin stays ahead of another local environment for writes.
                resetTraces();
                yield* runRoutedOn(
                  state,
                  atomRuntime,
                  registry,
                  LOCAL_ORIGIN_HOST.environmentId,
                  createPullRequestRouter()(WS_METHODS.pullRequestsRunAction, input),
                );
                expect(calls.filter((call) => call.endsWith(":mutation"))).toEqual([
                  "localOrigin:mutation",
                ]);

                // Local source routeIdentity rejection is preserved when alternate accounts differ.
                resetTraces();
                localAccountId = "456";
                switchedAccount = true;
                const rejected = yield* runRoutedOn(
                  state,
                  atomRuntime,
                  registry,
                  LOCAL_ORIGIN_HOST.environmentId,
                  createPullRequestRouter()(WS_METHODS.pullRequestsRunAction, input),
                ).pipe(Effect.result);
                expect(rejected).toMatchObject({
                  _tag: "Failure",
                  failure: routeIdentityFailure,
                });
                expect(calls.filter((call) => call.endsWith(":mutation"))).toEqual([
                  "localOrigin:mutation",
                ]);
                expect(inputs).toEqual([{ ...input, expectedAccountId: "123" }]);
              }),
          ),
        );
      },
    );

    it.effect(
      "blocks cross-environment routing on permission, disable, and unsupported gates",
      () => {
        const unsupported = Story.Host.define("unsupported-environment", {
          label: "Unsupported",
          httpBaseUrl: "http://localhost:3775",
          orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
        });

        const calls: Array<string> = [];
        const seenAllowStale: Array<boolean | undefined> = [];
        let alternateContacted = 0;
        const failure = new PullRequestOperationError({
          operation: "summary",
          detail: "source failed",
        });

        const wireAlternate = (host: FakeHost) => {
          host.setRpcHandler(
            WS_METHODS.pullRequestsRoutingIdentity,
            replyOk(() => {
              alternateContacted += 1;
              return encodeRoutingIdentity(makeRoutingIdentity());
            }),
          );
        };

        const story = Story.make({
          name: "pr-routing-permission-gates",
          hosts: [ORIGIN_HOST, LOCAL_HOST, unsupported],
        });

        return story(
          Story.Host.configure(ORIGIN_HOST, "install source handlers", (host) => {
            host.setRpcHandler(WS_METHODS.pullRequestsSummary, ({ socket, request }) =>
              Effect.sync(() => {
                calls.push("source-read");
                seenAllowStale.push((request.payload as { allowStale?: boolean }).allowStale);
                socket.sendExitFail(request.id, encodePrError(failure));
              }),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsRunAction,
              replyOk(() => {
                calls.push("source-write");
                return null;
              }),
            );
          }),
          Story.Host.configure(LOCAL_HOST, "guard untrusted local", wireAlternate),
          Story.Host.configure(unsupported, "guard unsupported host", wireAlternate),
          Story.Client.registerBearer(ORIGIN_HOST),
          Story.Client.registerBearer(LOCAL_HOST),
          Story.Client.awaitConnected(ORIGIN_HOST),
          Story.Client.awaitConnected(LOCAL_HOST),
          Story.Client.registerBearer(unsupported),
          Story.Client.awaitPhase(unsupported, "available"),
          Story.do("walk every permission, disable, and unsupported gate", (state) =>
            Effect.gen(function* () {
              const entries = yield* SubscriptionRef.get(state.registry().entries);
              expect(entries.get(unsupported.environmentId)?.unsupportedReason).toBeDefined();

              const { atomRuntime } = yield* makePullRequestAtoms(state);
              const registry = yield* Story.atomRegistry();
              const ref = {
                projectId: ProjectId.make("project-1"),
                repository: "private/repo",
                number: 7,
              };

              const checkSourceOnly = Effect.fn("PullRequestStory.checkSourceOnly")(function* (
                readAlso: boolean,
              ) {
                calls.length = 0;
                seenAllowStale.length = 0;
                const route = createPullRequestRouter();
                yield* runRoutedOn(
                  state,
                  atomRuntime,
                  registry,
                  ORIGIN_HOST.environmentId,
                  Effect.gen(function* () {
                    if (readAlso) {
                      yield* route(WS_METHODS.pullRequestsSummary, ref).pipe(Effect.flip);
                    }
                    yield* route(WS_METHODS.pullRequestsRunAction, { ...ref, action: "merge" });
                  }),
                );
                expect(alternateContacted).toBe(0);
                if (readAlso) expect(seenAllowStale).toEqual([undefined]);
                expect(calls).toEqual(
                  readAlso ? ["source-read", "source-write"] : ["source-write"],
                );
              });

              // default (no permissions set)
              yield* checkSourceOnly(true);

              // origin-off
              yield* setRoutingPermission(state, ORIGIN_HOST.environmentId, "off");
              yield* setRoutingPermission(state, LOCAL_HOST.environmentId, "read-write");
              yield* checkSourceOnly(true);

              // destination-off
              yield* setRoutingPermission(state, ORIGIN_HOST.environmentId, "read-write");
              yield* setRoutingPermission(state, LOCAL_HOST.environmentId, "off");
              yield* checkSourceOnly(true);

              // read-only (blocks writes)
              yield* setRoutingPermission(state, ORIGIN_HOST.environmentId, "read");
              yield* setRoutingPermission(state, LOCAL_HOST.environmentId, "read");
              yield* checkSourceOnly(false);

              // destination-disabled + destination-unsupported
              yield* setRoutingPermission(state, ORIGIN_HOST.environmentId, "read-write");
              yield* setRoutingPermission(state, LOCAL_HOST.environmentId, "read-write");
              yield* setRoutingPermission(state, unsupported.environmentId, "read-write");
              yield* state.registry().setEnabled(LOCAL_HOST.environmentId, false);
              yield* checkSourceOnly(true);
            }),
          ),
        );
      },
    );

    it.effect("verifies stored SSH profiles on both origin and destination before routing", () => {
      const sshHost = Story.Host.define("ssh-environment", {
        label: "SSH",
        httpBaseUrl: "https://ssh.example.test",
      });
      const bearerHost = Story.Host.define("bearer-environment", {
        label: "Bearer",
        httpBaseUrl: "https://bearer.example.test",
      });
      const sshTarget = {
        alias: "work",
        hostname: "work.example.test",
        username: "maria",
        port: 22,
      } as const;
      const sshProfile = new SshConnectionProfile({
        connectionId: "ssh-1",
        environmentId: sshHost.environmentId,
        label: "SSH",
        target: sshTarget,
      });

      let originSide: "ssh" | "bearer" = "ssh";
      const calls: Array<string> = [];

      const wireSymmetric = (host: FakeHost, side: "ssh" | "bearer") => {
        host.setRpcHandler(
          WS_METHODS.pullRequestsRouting,
          replyOk(() => {
            calls.push("source-probe");
            return encodeRoutingResult(makeRoutingResult());
          }),
        );
        host.setRpcHandler(
          WS_METHODS.pullRequestsRoutingIdentity,
          replyOk(() => {
            calls.push("alternate-probe");
            return encodeRoutingIdentity(makeRoutingIdentity());
          }),
        );
        host.setRpcHandler(WS_METHODS.pullRequestsRunAction, ({ socket, request }) =>
          Effect.sync(() => {
            const isOrigin = side === originSide;
            const payload = request.payload as { expectedAccountId?: string };
            if (isOrigin && payload.expectedAccountId !== undefined) {
              socket.sendExitFail(
                request.id,
                encodePrError(
                  new PullRequestOperationError({
                    operation: "routeIdentity",
                    detail: "Source guard refused.",
                  }),
                ),
              );
              return;
            }
            calls.push(isOrigin ? "source-write" : "alternate-write");
            socket.sendExitSuccess(request.id, null);
          }),
        );
        host.setRpcHandler(
          WS_METHODS.pullRequestsInvalidate,
          replyOk(() => null),
        );
      };

      const story = Story.make({
        name: "pr-ssh-profile-verification",
        hosts: [sshHost, bearerHost],
      });

      return story(
        Story.Host.configure(sshHost, "install ssh host handlers", (host) =>
          wireSymmetric(host, "ssh"),
        ),
        Story.Host.configure(bearerHost, "install bearer host handlers", (host) =>
          wireSymmetric(host, "bearer"),
        ),
        Story.do("register SSH host", (state) =>
          Effect.gen(function* () {
            const targetHost = state.host(sshHost);
            state.platform.ssh.setPrepareHandler(() =>
              Effect.succeed({
                bearerToken: "ssh-token-1",
                bootstrap: {
                  httpBaseUrl: targetHost.httpBaseUrl,
                  wsBaseUrl: targetHost.wsBaseUrl,
                  pairingToken: null,
                  target: sshTarget,
                },
              }),
            );
            yield* state.registry().register(
              new SshConnectionRegistration({
                target: new SshConnectionTarget({
                  environmentId: sshHost.environmentId,
                  connectionId: sshProfile.connectionId,
                  label: "SSH",
                }),
                profile: sshProfile,
                credential: new BearerConnectionCredential({ token: "ssh-token-1" }),
              }),
            );
          }),
        ),
        Story.Client.registerBearer(bearerHost),
        Story.Client.awaitConnected(sshHost),
        Story.Client.awaitConnected(bearerHost),
        Story.do("verify all 5 SSH profile states as both origin and destination", (state) =>
          Effect.gen(function* () {
            yield* setRoutingPermission(state, sshHost.environmentId, "read-write");
            yield* setRoutingPermission(state, bearerHost.environmentId, "read-write");
            const { atomRuntime } = yield* makePullRequestAtoms(state);
            const registry = yield* Story.atomRegistry();

            for (const side of ["origin", "destination"] as const) {
              originSide = side === "origin" ? "ssh" : "bearer";
              const originEnvId =
                side === "origin" ? sshHost.environmentId : bearerHost.environmentId;

              for (const stored of [
                "matching",
                "changed",
                "missing",
                "unavailable",
                "failed",
              ] as const) {
                state.storage.profiles.set(sshProfile.connectionId, sshProfile);
                state.storage.beforeProfileGet = undefined;
                calls.length = 0;

                if (stored === "changed") {
                  state.storage.profiles.set(
                    sshProfile.connectionId,
                    new SshConnectionProfile({
                      ...sshProfile,
                      target: { ...sshTarget, hostname: "replacement.example.test" },
                    }),
                  );
                } else if (stored === "missing") {
                  state.storage.profiles.delete(sshProfile.connectionId);
                } else if (stored === "failed") {
                  state.storage.beforeProfileGet = () =>
                    Effect.fail(
                      new ConnectionTransientError({
                        reason: "remote-unavailable",
                        detail: "Profile storage unavailable.",
                      }),
                    );
                }

                yield* runRoutedOn(
                  state,
                  atomRuntime,
                  registry,
                  originEnvId,
                  createPullRequestRouter()(WS_METHODS.pullRequestsRunAction, {
                    projectId: ProjectId.make("project-1"),
                    repository: "private/repo",
                    number: 7,
                    action: "merge",
                  }),
                  { omitProfileStore: stored === "unavailable" },
                );

                expect(calls).toEqual(
                  stored === "matching"
                    ? ["source-probe", "alternate-probe", "alternate-write"]
                    : ["source-write"],
                );
              }
            }
          }),
        ),
      );
    });

    it.effect("deduplicates concurrent shared metadata probes across cancellation", () => {
      let activeProbe: "origin" | "alternate" = "origin";
      let started = Deferred.makeUnsafe<void>();
      let release = Deferred.makeUnsafe<void>();
      let secondOriginProbeDone = Deferred.makeUnsafe<void>();
      let probes = 0;
      let originProbes = 0;
      const summary = makeSummary({ number: 7 });

      const story = Story.make({
        name: "pr-shared-metadata-probe-dedup",
        hosts: [ORIGIN_HOST, LOCAL_HOST],
      });

      return story(
        Story.Host.configure(ORIGIN_HOST, "install origin probe handler", (host) => {
          host.setRpcHandler(WS_METHODS.pullRequestsRouting, ({ socket, request }) =>
            Effect.gen(function* () {
              originProbes += 1;
              if (activeProbe === "origin") {
                probes += 1;
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
              }
              socket.sendExitSuccess(request.id, encodeRoutingResult(makeRoutingResult()));
              if (activeProbe === "alternate" && originProbes === 2) {
                yield* Deferred.succeed(secondOriginProbeDone, undefined);
              }
            }),
          );
          host.setRpcHandler(
            WS_METHODS.pullRequestsSummary,
            replyOk(() => encodeSummary(summary)),
          );
          host.setRpcHandler(
            WS_METHODS.pullRequestsReportState,
            replyOk(() => null),
          );
        }),
        Story.Host.configure(LOCAL_HOST, "install alternate probe handler", (host) => {
          host.setRpcHandler(WS_METHODS.pullRequestsRoutingIdentity, ({ socket, request }) =>
            Effect.gen(function* () {
              if (activeProbe === "alternate") {
                probes += 1;
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
              }
              socket.sendExitSuccess(request.id, encodeRoutingIdentity(makeRoutingIdentity()));
            }),
          );
          host.setRpcHandler(
            WS_METHODS.pullRequestsSummary,
            replyOk(() => encodeSummary(summary)),
          );
        }),
        Story.Client.registerBearer(ORIGIN_HOST),
        Story.Client.registerBearer(LOCAL_HOST),
        Story.Client.awaitConnected(ORIGIN_HOST),
        Story.Client.awaitConnected(LOCAL_HOST),
        Story.do("exercise origin and alternate shared probe cancellation", (state) =>
          Effect.gen(function* () {
            yield* setRoutingPermission(state, ORIGIN_HOST.environmentId, "read-write");
            yield* setRoutingPermission(state, LOCAL_HOST.environmentId, "read-write");
            const { atomRuntime } = yield* makePullRequestAtoms(state);
            const registry = yield* Story.atomRegistry();

            const read = () =>
              runRoutedOn(
                state,
                atomRuntime,
                registry,
                ORIGIN_HOST.environmentId,
                createPullRequestRouter()(WS_METHODS.pullRequestsSummary, {
                  projectId: ProjectId.make("project-1"),
                  repository: "acme/web",
                  number: 7,
                }),
              );

            for (const { probe, cancelled } of [
              { probe: "origin", cancelled: "first" },
              { probe: "origin", cancelled: "waiter" },
              { probe: "alternate", cancelled: "first" },
              { probe: "alternate", cancelled: "waiter" },
            ] as const) {
              activeProbe = probe;
              started = Deferred.makeUnsafe<void>();
              release = Deferred.makeUnsafe<void>();
              secondOriginProbeDone = Deferred.makeUnsafe<void>();
              probes = 0;
              originProbes = 0;

              const first = yield* Effect.forkChild(read());
              yield* Deferred.await(started);
              const waiter = yield* Effect.forkChild(read());
              if (probe === "alternate") yield* Deferred.await(secondOriginProbeDone);
              yield* yieldTurns(8);

              yield* Fiber.interrupt(cancelled === "first" ? first : waiter);
              yield* Deferred.succeed(release, undefined);

              const survivor = yield* Fiber.join(cancelled === "first" ? waiter : first);
              expect(survivor.number).toBe(7);
              expect(probes).toBe(cancelled === "first" ? 2 : 1);

              const followUp = yield* read();
              expect(followUp.number).toBe(7);
              expect(probes).toBe(cancelled === "first" ? 3 : 2);
            }
          }),
        ),
      );
    });

    it.effect(
      "preserves source detail metadata, reports draft state, refreshes identity before writes, and invalidates across routers",
      () => {
        let originAccountId = "123";
        const noted = Deferred.makeUnsafe<unknown>();
        const identities: Array<string> = [];
        const mutations: Array<{ environment: string; expectedAccountId: string | undefined }> = [];
        const invalidations: Array<{ environment: string; input: unknown }> = [];

        const story = Story.make({
          name: "pr-routed-detail-metadata-identity-refresh-invalidation",
          hosts: [ORIGIN_HOST, LOCAL_HOST],
        });

        return story(
          Story.Host.configure(ORIGIN_HOST, "install origin handlers", (host) => {
            host.setRpcHandler(
              WS_METHODS.pullRequestsRouting,
              replyOk(() => {
                identities.push("origin");
                return encodeRoutingResult(
                  makeRoutingResult({
                    accountId: originAccountId,
                    projectTitle: "source project",
                    workspaceRoot: "/srv/source/repo",
                  }),
                );
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsDetail, holdUntilInterrupted);
            host.setRpcHandler(WS_METHODS.pullRequestsSummary, holdUntilInterrupted);
            host.setRpcHandler(WS_METHODS.pullRequestsReportState, ({ socket, request }) =>
              Deferred.succeed(noted, request.payload).pipe(
                Effect.andThen(Effect.sync(() => socket.sendExitSuccess(request.id, null))),
              ),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsRunAction,
              replyOk((payload) => {
                mutations.push({
                  environment: "origin",
                  expectedAccountId: (payload as { expectedAccountId?: string }).expectedAccountId,
                });
                return null;
              }),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsInvalidate,
              replyOk((payload) => {
                invalidations.push({ environment: "origin", input: payload });
                return null;
              }),
            );
          }),
          Story.Host.configure(LOCAL_HOST, "install local handlers", (host) => {
            host.setRpcHandler(
              WS_METHODS.pullRequestsRoutingIdentity,
              replyOk(() => {
                identities.push("local");
                return encodeRoutingIdentity(makeRoutingIdentity({ accountId: "123" }));
              }),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsDetail,
              replyOk(() =>
                encodeDetail(
                  makeDetail({
                    projectId: ProjectId.make("local-project"),
                    projectTitle: "local project",
                    workspaceRoot: "/Users/local/repo",
                    repository: "acme/web",
                    number: 7,
                    title: "github title",
                    state: "closed",
                    isDraft: true,
                    updatedAt: "2026-10-10T01:52:36Z",
                  }),
                ),
              ),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsSummary,
              replyOk(() => encodeSummary(makeSummary({ number: 7 }))),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsRunAction,
              replyOk((payload) => {
                mutations.push({
                  environment: "local",
                  expectedAccountId: (payload as { expectedAccountId?: string }).expectedAccountId,
                });
                return null;
              }),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsInvalidate,
              replyOk((payload) => {
                invalidations.push({ environment: "local", input: payload });
                return null;
              }),
            );
          }),
          Story.Client.registerBearer(ORIGIN_HOST),
          Story.Client.registerBearer(LOCAL_HOST),
          Story.Client.awaitConnected(ORIGIN_HOST),
          Story.Client.awaitConnected(LOCAL_HOST),
          Story.do(
            "verify routed detail metadata + reportState, then identity refresh and cross-router invalidation",
            (state) =>
              Effect.gen(function* () {
                yield* setRoutingPermission(state, ORIGIN_HOST.environmentId, "read-write");
                yield* setRoutingPermission(state, LOCAL_HOST.environmentId, "read-write");
                const { atomRuntime } = yield* makePullRequestAtoms(state);
                const registry = yield* Story.atomRegistry();

                const reference = {
                  projectId: ProjectId.make("project-1"),
                  repository: "acme/web",
                  number: 7,
                };
                const hostedReference = { ...reference, host: "github.com", allowStale: false };

                // Routed detail keeps origin workspace metadata and reports draft state.
                const detail = yield* runRoutedOn(
                  state,
                  atomRuntime,
                  registry,
                  ORIGIN_HOST.environmentId,
                  createPullRequestRouter()(WS_METHODS.pullRequestsDetail, reference),
                );
                expect(detail).toMatchObject({
                  projectId: "project-1",
                  projectTitle: "source project",
                  workspaceRoot: "/srv/source/repo",
                  title: "github title",
                  state: "closed",
                  isDraft: true,
                  updatedAt: "2026-10-10T01:52:36Z",
                });
                expect(yield* Deferred.await(noted)).toEqual({
                  reference,
                  state: "closed",
                  isDraft: true,
                });

                // Identity refresh before write and invalidation fanout across routers.
                identities.length = 0;
                invalidations.length = 0;
                const route = createPullRequestRouter();
                yield* runRoutedOn(
                  state,
                  atomRuntime,
                  registry,
                  ORIGIN_HOST.environmentId,
                  Effect.gen(function* () {
                    yield* route(WS_METHODS.pullRequestsSummary, reference);
                    originAccountId = "456";
                    yield* route(WS_METHODS.pullRequestsRunAction, {
                      ...reference,
                      action: "merge",
                    });

                    expect(identities.filter((env) => env === "origin")).toHaveLength(2);
                    expect(mutations).toEqual([
                      { environment: "origin", expectedAccountId: "456" },
                    ]);
                    expect(invalidations).toEqual(
                      expect.arrayContaining([
                        {
                          environment: "origin",
                          input: { reference: expect.objectContaining(reference) },
                        },
                        { environment: "origin", input: { reference: hostedReference } },
                        { environment: "local", input: { reference: hostedReference } },
                        { environment: "origin", input: {} },
                        { environment: "local", input: {} },
                      ]),
                    );

                    invalidations.length = 0;
                    const refresh = createPullRequestRouter();
                    yield* refresh(WS_METHODS.pullRequestsInvalidate, { reference });
                    expect(invalidations).toContainEqual({
                      environment: "local",
                      input: { reference: hostedReference },
                    });

                    invalidations.length = 0;
                    yield* refresh(WS_METHODS.pullRequestsInvalidate, {});
                    expect(invalidations).toContainEqual({ environment: "local", input: {} });
                  }),
                );
              }),
          ),
        );
      },
    );
  });

  describe("quick merge safety, head pinning, action replies, and optimistic rollback", () => {
    it.effect(
      "rejects unsafe quick merges without blocking the lane and pins headSha on safe merges",
      () => {
        let mode: "closed" | "draft" | "permission" | "stack" | "method" | "safe" = "closed";
        const calls: Array<string> = [];
        const pinned: Array<string | undefined> = [];

        const story = Story.make({
          name: "pr-quick-merge-safety-and-head-pinning",
          hosts: [ORIGIN_HOST],
        });

        return story(
          Story.Host.configure(
            ORIGIN_HOST,
            "install detail, stack, and runAction handlers",
            (host) => {
              host.setRpcHandler(
                WS_METHODS.pullRequestsDetail,
                replyOk(() =>
                  encodeDetail(
                    makeDetail({
                      state: mode === "closed" ? "closed" : "open",
                      isDraft: mode === "draft",
                      ...(mode === "safe" ? { headSha: "checked-head" } : {}),
                      capabilities: {
                        ...makeDetail().capabilities,
                        actions: ["merge"],
                        stackActions: mode !== "safe",
                      },
                      viewerPermissions: {
                        ...makeDetail().viewerPermissions,
                        actions: mode === "permission" ? [] : ["merge"],
                      },
                    }),
                  ),
                ),
              );
              host.setRpcHandler(
                WS_METHODS.pullRequestsStack,
                replyOk(() => encodeStack(mode === "stack" ? makeStack() : null)),
              );
              host.setRpcHandler(
                WS_METHODS.pullRequestsRunAction,
                replyOk((payload) => {
                  const actionInput = payload as PullRequestActionInput;
                  calls.push(actionInput.action);
                  if (actionInput.action === "merge") pinned.push(actionInput.expectedHeadSha);
                  return null;
                }),
              );
            },
          ),
          Story.Client.registerBearer(ORIGIN_HOST),
          Story.Client.awaitConnected(ORIGIN_HOST),
          Story.do(
            "verify all unsafe guards keep serial lane moving, then verify headSha pinning",
            (state) =>
              Effect.gen(function* () {
                const { atoms } = yield* makePullRequestAtoms(state);
                const registry = yield* Story.atomRegistry();
                const target = {
                  environmentId: ORIGIN_HOST.environmentId,
                  input: {
                    projectId: ProjectId.make("project-1"),
                    repository: "acme/web",
                    number: 1,
                  },
                };

                for (const reason of [
                  "closed",
                  "draft",
                  "permission",
                  "stack",
                  "method",
                ] as const) {
                  mode = reason;
                  calls.length = 0;
                  const merge = yield* Effect.forkChild(
                    Effect.exit(
                      atoms.runAction.run(registry, {
                        ...target,
                        input: {
                          ...target.input,
                          action: "merge",
                          resolveMergeMethod: () => {
                            if (reason === "method") {
                              throw new Error("No merge method is available.");
                            }
                            return "squash";
                          },
                        },
                      }),
                    ),
                    { startImmediately: true },
                  );
                  const close = yield* Effect.forkChild(
                    Effect.exit(
                      atoms.runAction.run(registry, {
                        ...target,
                        input: { ...target.input, action: "close" },
                      }),
                    ),
                    { startImmediately: true },
                  );
                  const results = yield* Fiber.joinAll([merge, close]);
                  expect(results.map((result) => result._tag)).toEqual(["Failure", "Success"]);
                  expect(calls).toEqual(["close"]);
                }

                // Safe quick merge pins judged headSha unless caller already provided one.
                mode = "safe";
                for (const shown of [{}, { expectedHeadSha: "shown-head" }]) {
                  yield* atoms.runAction.run(registry, {
                    ...target,
                    input: {
                      ...target.input,
                      action: "merge",
                      resolveMergeMethod: () => "squash" as const,
                      ...shown,
                    },
                  });
                }
                expect(pinned).toEqual(["checked-head", "shown-head"]);
              }),
          ),
        );
      },
    );

    it.effect(
      "patches readers from action replies, propagates detail mergeability, and guards against late pre-mutation refreshes",
      () => {
        let currentDetail = makeDetail({ mergeability: "conflicting", observedAt: 300 });
        let currentListRow = makeListEntry({ observedAt: 100 });
        let stallSecondDetailRead = false;
        let detailReads = 0;
        const reads: Array<string> = [];
        const started = Deferred.makeUnsafe<void>();
        const release = Deferred.makeUnsafe<void>();
        const settled = Deferred.makeUnsafe<void>();
        const target = { environmentId: ORIGIN_HOST.environmentId, input: ACTION_REFERENCE };

        const story = Story.make({
          name: "pr-action-replies-mergeability-and-stale-refresh-guard",
          hosts: [ORIGIN_HOST],
        });

        return story(
          Story.Host.configure(ORIGIN_HOST, "install read and merge action handlers", (host) => {
            installSilentRefreshStream(host);
            host.setRpcHandler(WS_METHODS.pullRequestsDetail, ({ socket, request }) =>
              Effect.gen(function* () {
                reads.push("detail");
                detailReads += 1;
                const snapshot = currentDetail;
                if (stallSecondDetailRead && detailReads === 2) {
                  yield* Effect.gen(function* () {
                    yield* Deferred.succeed(started, undefined);
                    yield* Deferred.await(release);
                    if (socket.readyState === FakeWebSocket.OPEN) {
                      socket.sendExitSuccess(request.id, encodeDetail(snapshot));
                    }
                  }).pipe(Effect.ensuring(Deferred.succeed(settled, undefined)));
                  return;
                }
                if (socket.readyState === FakeWebSocket.OPEN) {
                  socket.sendExitSuccess(request.id, encodeDetail(snapshot));
                }
              }),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsPreview,
              replyOk(() => {
                reads.push("preview");
                return encodePreview(
                  makePreview({ state: "open", isDraft: true, observedAt: 100 }),
                );
              }),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsSummary,
              replyOk(() => {
                reads.push("summary");
                return encodeSummary(
                  makeSummary({ state: "open", isDraft: true, observedAt: 100 }),
                );
              }),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsList,
              replyOk((payload) => {
                const { state } = payload as PullRequestListInput;
                reads.push(`list:${state}`);
                return encodeListResult(makeListResult(state === "merged" ? [] : [currentListRow]));
              }),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsRunAction,
              replyOk(() => {
                currentDetail = { ...currentDetail, state: "merged" };
                return encodeSummary(ACTION_REPLY);
              }),
            );
          }),
          Story.Client.registerBearer(ORIGIN_HOST),
          Story.Client.awaitConnected(ORIGIN_HOST),
          Story.do("propagate detail mergeability only for matching branches", (state) =>
            Effect.scoped(
              Effect.gen(function* () {
                const { atoms } = yield* makePullRequestAtoms(state);
                const registry = yield* Story.atomRegistry();
                const list = atoms.list({
                  environmentId: ORIGIN_HOST.environmentId,
                  input: { state: "open" },
                });
                const detailAtom = atoms.detail(target);
                registry.mount(list);
                registry.mount(detailAtom);
                yield* Effect.promise(() => executeAtomQuery(registry, list));
                const mergeability = () => valueOf(registry, list).entries[0]?.mergeability;

                yield* Effect.promise(() => executeAtomQuery(registry, detailAtom));
                expect(mergeability()).toBe("conflicting");

                currentDetail = {
                  ...currentDetail,
                  baseBranch: "release",
                  mergeability: "mergeable",
                  observedAt: 400,
                };
                yield* Effect.promise(() =>
                  executeAtomQuery(registry, detailAtom, { refresh: true }),
                );
                expect(mergeability()).toBe("conflicting");
              }),
            ),
          ),
          Story.do(
            "patch readers and lists from action reply and refetch unmatched list",
            (state) =>
              Effect.scoped(
                Effect.gen(function* () {
                  state.storage.queryCache.clear();
                  currentDetail = makeDetail({ state: "open", isDraft: true, observedAt: 100 });
                  currentListRow = makeListEntry({ state: "open", isDraft: true, observedAt: 100 });
                  const replies: Array<unknown> = [];
                  const listAnswers: Array<unknown> = [];
                  const { atomRuntime, atoms } = yield* makePullRequestAtoms(state, {
                    actionReply: (replyTarget, reply) =>
                      Effect.sync(() => void replies.push({ target: replyTarget, reply })),
                    list: (_listTarget, value) =>
                      Effect.sync(() => void listAnswers.push(value.entries)),
                  });
                  const registry = yield* Story.atomRegistry();
                  const list = (input: PullRequestListInput) =>
                    atoms.list({ environmentId: target.environmentId, input });

                  const readers: ReadonlyArray<
                    Atom.Atom<AsyncResult.AsyncResult<object, unknown>>
                  > = [
                    atoms.detail(target),
                    atoms.preview(target),
                    createLinkedPullRequestSummaryAtomFamily(atomRuntime, atoms.refreshes)(target),
                  ];
                  const all = list({ state: "all" });
                  const openDrafts = list({ state: "open", filters: { draft: "only" } });
                  const merged = list({ state: "merged" });
                  const literal = list({ state: "all", query: "is:draft" });
                  yield* mountAndLoad(registry, [...readers, all, openDrafts, merged, literal]);
                  reads.length = 0;

                  const answer = yield* Effect.exit(
                    atoms.runAction.run(registry, {
                      ...target,
                      input: { ...ACTION_REFERENCE, action: "merge" },
                    }),
                  );
                  expect(answer).toMatchObject({ _tag: "Success", value: ACTION_REPLY });
                  for (const atom of readers) {
                    expect(valueOf(registry, atom)).toMatchObject({
                      state: "merged",
                      isDraft: false,
                      title: "Ship it",
                    });
                  }
                  expect(valueOf(registry, all).entries).toMatchObject([
                    { state: "merged", isDraft: false, observedAt: 100 },
                  ]);
                  expect(valueOf(registry, openDrafts).entries).toEqual([]);
                  expect(valueOf(registry, literal).entries).toMatchObject([
                    { state: "merged", isDraft: false },
                  ]);
                  expect(replies).toEqual([{ target, reply: ACTION_REPLY }]);

                  const summaryKey = queryPersistenceKey(
                    "environment-data:pull-requests:linked-summary",
                    ACTION_REFERENCE,
                  );
                  expect(
                    decodeJsonUnknown(
                      state.storage.queryCache.get(`${ORIGIN_HOST.environmentId}::${summaryKey}`) ??
                        "null",
                    ),
                  ).toMatchObject({ state: "merged" });
                  expect(listAnswers).toContainEqual([
                    expect.objectContaining({ state: "merged" }),
                  ]);

                  yield* AtomRegistry.getResult(registry, merged, { suspendOnWaiting: true });
                  expect(reads).toEqual(["list:merged"]);
                }),
              ),
          ),
          Story.do("keep action reply when a pre-mutation refresh answers late", (state) =>
            Effect.scoped(
              Effect.gen(function* () {
                state.storage.queryCache.clear();
                currentDetail = makeDetail({ state: "open", isDraft: false, observedAt: 100 });
                detailReads = 0;
                stallSecondDetailRead = true;
                const { atoms } = yield* makePullRequestAtoms(state);
                const registry = yield* Story.atomRegistry();
                const detail = atoms.detail(target);
                registry.mount(detail);
                yield* AtomRegistry.getResult(registry, detail, { suspendOnWaiting: true });

                registry.refresh(detail);
                yield* Deferred.await(started);

                yield* Effect.exit(
                  atoms.runAction.run(registry, {
                    ...target,
                    input: { ...ACTION_REFERENCE, action: "merge" },
                  }),
                );
                yield* Deferred.succeed(release, undefined);
                yield* Deferred.await(settled);

                expect(
                  (yield* AtomRegistry.getResult(registry, detail, { suspendOnWaiting: true }))
                    .state,
                ).toBe("merged");
                expect(valueOf(registry, detail).state).toBe("merged");
              }),
            ),
          ),
        );
      },
    );

    it.effect(
      "applies optimistic updates for actions, title, labels, and checks, and rolls back cleanly on host refusal",
      () => {
        const existingLabel = { name: "existing", color: "111111" };
        const addedLabel = { name: "new", color: "abcdef" };
        const target = { environmentId: ORIGIN_HOST.environmentId, input: ACTION_REFERENCE };

        let reads = 0;
        let checksReads = 0;
        let sent = Deferred.makeUnsafe<void>();
        let release = Deferred.makeUnsafe<void>();
        let detailData = makeDetail();
        let previewData = makePreview();
        let summaryData = makeSummary();
        let listRowData = makeListEntry();
        let actionBehavior:
          | { readonly kind: "succeed"; readonly reply: PullRequestSummary }
          | { readonly kind: "fail"; readonly detail: string } = {
          kind: "succeed",
          reply: ACTION_REPLY,
        };
        let refuseMutation = false;

        const story = Story.make({
          name: "pr-optimistic-updates-and-rollback",
          hosts: [ORIGIN_HOST],
        });

        return story(
          Story.Host.configure(ORIGIN_HOST, "install optimistic PR mutation handlers", (host) => {
            installSilentRefreshStream(host);
            host.setRpcHandler(
              WS_METHODS.pullRequestsDetail,
              replyOk(() => {
                reads += 1;
                return encodeDetail({
                  ...detailData,
                  observedAt: (detailData.observedAt ?? 0) + reads,
                });
              }),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsPreview,
              replyOk(() => {
                reads += 1;
                return encodePreview({
                  ...previewData,
                  observedAt: (previewData.observedAt ?? 0) + reads,
                });
              }),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsSummary,
              replyOk(() => {
                reads += 1;
                return encodeSummary(summaryData);
              }),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsList,
              replyOk(() => {
                reads += 1;
                return encodeListResult(makeListResult([listRowData]));
              }),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsLabelCandidates,
              replyOk(() =>
                encodeLabelCandidates({
                  candidates: [
                    { ...existingLabel, description: null, isApplied: true },
                    { ...addedLabel, description: null, isApplied: false },
                  ],
                  truncated: false,
                }),
              ),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsChecks,
              ({ socket, request, interrupted }) => {
                if (checksReads++ === 0) {
                  return Effect.sync(() =>
                    socket.sendExitSuccess(
                      request.id,
                      encodeChecks({ state: "open", checks: [], observedAt: 100 }),
                    ),
                  );
                }
                return Deferred.await(interrupted).pipe(Effect.ensuring(Effect.void));
              },
            );
            host.setRpcHandler(WS_METHODS.pullRequestsRunAction, ({ socket, request }) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(sent, undefined);
                yield* Deferred.await(release);
                if (actionBehavior.kind === "fail") {
                  socket.sendExitFail(
                    request.id,
                    encodePrError(
                      new PullRequestOperationError({
                        operation: "runAction",
                        detail: actionBehavior.detail,
                      }),
                    ),
                  );
                  return;
                }
                const reply = actionBehavior.reply;
                detailData = {
                  ...detailData,
                  state: reply.state,
                  isDraft: reply.isDraft ?? detailData.isDraft,
                  ...(reply.autoMergeEnabled === undefined
                    ? {}
                    : { autoMergeEnabled: reply.autoMergeEnabled }),
                  updatedAt: reply.updatedAt,
                  observedAt: reply.observedAt,
                };
                socket.sendExitSuccess(request.id, encodeSummary(reply));
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsUpdate, ({ socket, request }) =>
              Effect.gen(function* () {
                const payload = request.payload as { readonly title?: string };
                yield* Deferred.succeed(sent, undefined);
                yield* Deferred.await(release);
                if (refuseMutation) {
                  socket.sendExitFail(
                    request.id,
                    encodePrError(
                      new PullRequestOperationError({
                        operation: "update",
                        detail: "Title update refused.",
                      }),
                    ),
                  );
                  return;
                }
                const nextTitle = payload.title ?? detailData.title;
                detailData = { ...detailData, title: nextTitle };
                previewData = { ...previewData, title: nextTitle };
                listRowData = { ...listRowData, title: nextTitle };
                socket.sendExitSuccess(request.id, null);
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsSetLabels, ({ socket, request }) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(sent, undefined);
                yield* Deferred.await(release);
                if (refuseMutation) {
                  socket.sendExitFail(
                    request.id,
                    encodePrError(
                      new PullRequestOperationError({
                        operation: "setLabels",
                        detail: "Label update refused.",
                      }),
                    ),
                  );
                  return;
                }
                socket.sendExitSuccess(request.id, null);
              }),
            );
          }),
          Story.Client.registerBearer(ORIGIN_HOST),
          Story.Client.awaitConnected(ORIGIN_HOST),
          Story.do("show all 6 optimistic action transitions before host replies", (state) =>
            Effect.gen(function* () {
              for (const [action, shown, from] of [
                ["close", { state: "closed" as const }, "open" as const],
                ["reopen", { state: "open" as const }, "closed" as const],
                ["ready", { isDraft: false }, "open" as const],
                ["draft", { isDraft: true }, "open" as const],
                ["enable-auto-merge", { autoMergeEnabled: true }, "open" as const],
                ["disable-auto-merge", { autoMergeEnabled: false }, "open" as const],
              ] as const) {
                state.storage.queryCache.clear();
                sent = Deferred.makeUnsafe<void>();
                release = Deferred.makeUnsafe<void>();
                const autoMergeFields =
                  action === "disable-auto-merge"
                    ? {
                        mergeQueue: { position: 1, state: "queued" as const },
                        autoMergeMethod: "squash" as const,
                      }
                    : {};
                summaryData = makeSummary({
                  state: from,
                  isDraft: action === "ready",
                  autoMergeEnabled: action === "disable-auto-merge",
                  ...autoMergeFields,
                });
                detailData = makeDetail({
                  state: from,
                  isDraft: action === "ready",
                  autoMergeEnabled: action === "disable-auto-merge",
                  ...autoMergeFields,
                });
                previewData = makePreview({ state: from, isDraft: action === "ready" });
                listRowData = makeListEntry({ state: from, isDraft: action === "ready" });
                actionBehavior = {
                  kind: "succeed",
                  reply: {
                    ...summaryData,
                    ...shown,
                    updatedAt: "2026-10-27T10:00:00Z",
                    observedAt: 200,
                  },
                };

                yield* Effect.scoped(
                  Effect.gen(function* () {
                    const { atomRuntime, atoms } = yield* makePullRequestAtoms(state);
                    const registry = yield* Story.atomRegistry();
                    const readers: ReadonlyArray<
                      Atom.Atom<AsyncResult.AsyncResult<object, unknown>>
                    > = [
                      atoms.detail(target),
                      atoms.preview(target),
                      createLinkedPullRequestSummaryAtomFamily(
                        atomRuntime,
                        atoms.refreshes,
                      )(target),
                    ];
                    const list = atoms.list({
                      environmentId: target.environmentId,
                      input: { state: from },
                    });
                    yield* mountAndLoad(registry, [...readers, list]);
                    reads = 0;

                    const acting = yield* Effect.exit(
                      atoms.runAction.run(registry, {
                        ...target,
                        input: { ...ACTION_REFERENCE, action },
                      }),
                    ).pipe(Effect.forkScoped);
                    yield* Deferred.await(sent);

                    for (const atom of readers.slice(
                      0,
                      action.includes("auto-merge") ? 1 : readers.length,
                    )) {
                      expect(valueOf(registry, atom)).toMatchObject(shown);
                    }
                    const rows = valueOf(registry, list).entries;
                    if ("state" in shown) expect(rows).toEqual([]);
                    else if ("isDraft" in shown) expect(rows).toMatchObject([shown]);
                    else expect(rows).toHaveLength(1);

                    yield* Deferred.succeed(release, undefined);
                    yield* Fiber.join(acting);

                    if (action === "reopen") yield* Story.awaitAtomSettled(registry, readers[0]!);
                    else yield* yieldTurns(4);

                    expect(valueOf(registry, readers[0]!)).toMatchObject({
                      ...shown,
                      updatedAt: "2026-10-27T10:00:00Z",
                    });
                    if (action === "disable-auto-merge") {
                      const summary = valueOf(registry, readers[2]!);
                      expect(summary).not.toHaveProperty("mergeQueue");
                      expect(summary).not.toHaveProperty("autoMergeMethod");
                    }
                    expect(reads).toBe(action === "reopen" ? 1 : 0);
                  }),
                );
              }
            }),
          ),
          Story.do("roll back refused close without persisting optimistic state", (state) =>
            Effect.scoped(
              Effect.gen(function* () {
                state.storage.queryCache.clear();
                sent = Deferred.makeUnsafe<void>();
                release = Deferred.makeUnsafe<void>();
                detailData = makeDetail({ state: "open", isDraft: false, observedAt: 100 });
                listRowData = makeListEntry({ state: "open", isDraft: false, observedAt: 100 });
                actionBehavior = { kind: "fail", detail: "You cannot close this pull request." };

                const { atoms } = yield* makePullRequestAtoms(state);
                const registry = yield* Story.atomRegistry();
                const detail = atoms.detail(target);
                const list = atoms.list({
                  environmentId: target.environmentId,
                  input: { state: "open" },
                });
                yield* mountAndLoad(registry, [detail, list]);

                const acting = yield* Effect.exit(
                  atoms.runAction.run(registry, {
                    ...target,
                    input: { ...ACTION_REFERENCE, action: "close" },
                  }),
                ).pipe(Effect.forkScoped);
                yield* Deferred.await(sent);
                expect(valueOf(registry, detail).state).toBe("closed");

                const held = valueOf(registry, pullRequestHostAnswer(list)).entries;
                const shownHeld = () =>
                  editHeldPullRequestListEntries({ state: "open" }, held, () =>
                    registry.get(
                      pullRequestPendingEditsFor(target.environmentId, ACTION_REFERENCE),
                    ),
                  );
                expect(shownHeld()).toEqual([]);

                yield* Deferred.succeed(release, undefined);
                expect((yield* Fiber.join(acting))._tag).toBe("Failure");
                expect(valueOf(registry, detail).state).toBe("open");
                expect(valueOf(registry, list).entries).toMatchObject([{ state: "open" }]);
                expect(shownHeld()).toMatchObject([{ state: "open" }]);
                expect(
                  [...state.storage.queryCache.values()].some((payload) =>
                    payload.includes('"closed"'),
                  ),
                ).toBe(false);
              }),
            ),
          ),
          Story.do("show title edits optimistically and keep only when accepted", (state) =>
            Effect.gen(function* () {
              for (const outcome of ["refused", "accepted"] as const) {
                state.storage.queryCache.clear();
                reads = 0;
                refuseMutation = outcome === "refused";
                sent = Deferred.makeUnsafe<void>();
                release = Deferred.makeUnsafe<void>();
                detailData = makeDetail({ state: "open", title: "Original", observedAt: 0 });
                previewData = makePreview({ state: "open", title: "Original", observedAt: 0 });
                listRowData = makeListEntry({
                  state: "open",
                  title: "Original",
                  updatedAt: ACTION_REPLY.updatedAt,
                });

                yield* Effect.scoped(
                  Effect.gen(function* () {
                    let held: ReadonlyArray<PullRequestListEntry> = [];
                    let observedTitle = "Original";
                    const { atoms } = yield* makePullRequestAtoms(state, {
                      detail: (_detailTarget, detail) =>
                        Effect.sync(() => void (observedTitle = detail.title)),
                      acceptedEdit: (_editTarget, edit) =>
                        Effect.sync(() => {
                          observedTitle = edit.title ?? observedTitle;
                          held = editHeldPullRequestListEntries({ state: "open" }, held, () => [
                            edit,
                          ]);
                        }),
                    });
                    const registry = yield* Story.atomRegistry();
                    const detail = atoms.detail(target);
                    const preview = atoms.preview(target);
                    const list = atoms.list({
                      environmentId: target.environmentId,
                      input: { state: "open" },
                    });
                    yield* mountAndLoad(registry, [detail, preview, list]);
                    held = valueOf(registry, pullRequestHostAnswer(list)).entries;
                    const retained = heldPullRequestListEntriesAtom(
                      target.environmentId,
                      { state: "open" },
                      held,
                    );
                    registry.mount(retained);
                    const titles = () => [
                      valueOf(registry, detail).title,
                      valueOf(registry, preview).title,
                      valueOf(registry, list).entries[0]?.title,
                      applyPullRequestSummaryEdits(
                        ACTION_REFERENCE,
                        { ...ACTION_REPLY, title: observedTitle },
                        registry.get(pullRequestPendingEditsAtom(target.environmentId)),
                      )?.title,
                    ];

                    const editing = yield* Effect.exit(
                      atoms.update.run(registry, {
                        ...target,
                        input: { ...ACTION_REFERENCE, title: "Edited" },
                      }),
                    ).pipe(Effect.forkScoped);
                    yield* Deferred.await(sent);
                    expect(titles()).toEqual(["Edited", "Edited", "Edited", "Edited"]);

                    yield* Deferred.succeed(release, undefined);
                    yield* Fiber.join(editing);

                    const expected = outcome === "refused" ? "Original" : "Edited";
                    expect(titles()).toEqual([expected, expected, expected, expected]);
                    expect(observedTitle).toBe(expected);
                    expect(held[0]?.title).toBe(expected);
                    expect(valueOf(registry, retained)[0]?.title).toBe(expected);
                    expect(reads).toBe(3);
                  }),
                );
              }
            }),
          ),
          Story.do("keep label edits on retained rows only when accepted", (state) =>
            Effect.gen(function* () {
              for (const outcome of ["refused", "accepted"] as const) {
                state.storage.queryCache.clear();
                refuseMutation = outcome === "refused";
                sent = Deferred.makeUnsafe<void>();
                release = Deferred.makeUnsafe<void>();
                detailData = makeDetail({ state: "open", labels: [existingLabel] });

                yield* Effect.scoped(
                  Effect.gen(function* () {
                    let held: ReadonlyArray<PullRequestListEntry> = [
                      makeListEntry({ labels: [existingLabel] }),
                    ];
                    const { atoms } = yield* makePullRequestAtoms(state, {
                      acceptedEdit: (_editTarget, edit) =>
                        Effect.sync(() => {
                          held = editHeldPullRequestListEntries({ state: "open" }, held, () => [
                            edit,
                          ]);
                        }),
                    });
                    const registry = yield* Story.atomRegistry();
                    const retained = heldPullRequestListEntriesAtom(
                      target.environmentId,
                      { state: "open" },
                      held,
                    );
                    registry.mount(retained);
                    const detail = atoms.detail(target);
                    const candidates = atoms.labelCandidates(target);
                    yield* mountAndLoad(registry, [detail, candidates]);

                    const labelling = yield* Effect.exit(
                      atoms.setLabels.run(registry, {
                        ...target,
                        input: { ...ACTION_REFERENCE, labels: ["new"], applied: true },
                      }),
                    ).pipe(Effect.forkScoped);
                    yield* Deferred.await(sent);
                    expect(valueOf(registry, detail).labels).toEqual([existingLabel, addedLabel]);
                    expect(
                      valueOf(registry, candidates).candidates.map(
                        (candidate) => candidate.isApplied,
                      ),
                    ).toEqual([true, true]);

                    yield* Deferred.succeed(release, undefined);
                    expect((yield* Fiber.join(labelling))._tag).toBe(
                      outcome === "refused" ? "Failure" : "Success",
                    );
                    if (outcome === "refused") yield* Story.awaitAtomSettled(registry, candidates);

                    const expectedLabels =
                      outcome === "refused" ? [existingLabel] : [existingLabel, addedLabel];
                    expect(held[0]?.labels).toEqual(expectedLabels);
                    expect(valueOf(registry, retained)[0]?.labels).toEqual(expectedLabels);
                    expect(valueOf(registry, detail).labels).toEqual(expectedLabels);
                    expect(
                      valueOf(registry, candidates).candidates.map(
                        (candidate) => candidate.isApplied,
                      ),
                    ).toEqual(outcome === "refused" ? [true, false] : [true, true]);
                  }),
                );
              }
            }),
          ),
          Story.do("keep closed state in checks panel while re-read stays pending", (state) =>
            Effect.scoped(
              Effect.gen(function* () {
                state.storage.queryCache.clear();
                sent = Deferred.makeUnsafe<void>();
                release = Deferred.makeUnsafe<void>();
                checksReads = 0;
                actionBehavior = {
                  kind: "succeed",
                  reply: { ...ACTION_REPLY, state: "closed" },
                };

                const { atoms } = yield* makePullRequestAtoms(state);
                const registry = yield* Story.atomRegistry();
                const checks = atoms.checks(target);
                yield* mountAndLoad(registry, [checks]);

                const acting = yield* Effect.exit(
                  atoms.runAction.run(registry, {
                    ...target,
                    input: { ...ACTION_REFERENCE, action: "close" },
                  }),
                ).pipe(Effect.forkScoped);
                yield* Deferred.await(sent);
                expect(valueOf(registry, checks)?.state).toBe("closed");

                yield* Deferred.succeed(release, undefined);
                yield* Fiber.join(acting);
                expect(valueOf(registry, checks)?.state).toBe("closed");
              }),
            ),
          ),
        );
      },
    );
  });

  describe("cold-start stack persistence and open-detail host-edit refresh", () => {
    it.effect(
      "paints persisted stack immediately on cold restart and refreshes open merged detail after 60s",
      () => {
        const stackReadSent = Deferred.makeUnsafe<void>();
        let blockStackReads = false;
        let body = "Old description";
        let detailReads = 0;

        const story = Story.make({
          name: "pr-cold-start-stack-and-merged-detail-refresh",
          hosts: [ORIGIN_HOST],
        });

        return story(
          Story.Host.configure(ORIGIN_HOST, "install stack and merged detail handlers", (host) => {
            installSilentRefreshStream(host);
            host.setRpcHandler(WS_METHODS.pullRequestsStack, ({ socket, request, interrupted }) =>
              blockStackReads
                ? Deferred.succeed(stackReadSent, undefined).pipe(
                    Effect.andThen(Deferred.await(interrupted)),
                    Effect.ensuring(Effect.void),
                  )
                : Effect.sync(() => socket.sendExitSuccess(request.id, encodeStack(null))),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsDetail,
              replyOk(() => {
                detailReads += 1;
                return encodeDetail(makeDetail({ body, state: "merged" }));
              }),
            );
          }),
          Story.Client.registerBearer(ORIGIN_HOST),
          Story.Client.awaitConnected(ORIGIN_HOST),
          Story.do("populate persisted null stack answer", (state) =>
            Effect.scoped(
              Effect.gen(function* () {
                const { atomRuntime } = yield* makePullRequestAtoms(state);
                const registry = yield* Story.atomRegistry();
                const target = {
                  environmentId: ORIGIN_HOST.environmentId,
                  input: ACTION_REFERENCE,
                };
                const stacks = createPullRequestStackAtomFamily(atomRuntime);
                yield* mountAndLoad(registry, [stacks(target)]);
                expect(registry.get(stacks.answered(target))).toBe(true);
                blockStackReads = true;
              }),
            ),
          ),
          Story.Client.restart(),
          Story.Client.awaitConnected(ORIGIN_HOST),
          Story.do("paint saved null stack immediately while host read stays pending", (state) =>
            Effect.scoped(
              Effect.gen(function* () {
                const { atomRuntime } = yield* makePullRequestAtoms(state);
                const registry = yield* Story.atomRegistry();
                const target = {
                  environmentId: ORIGIN_HOST.environmentId,
                  input: ACTION_REFERENCE,
                };
                const waitingStacks = createPullRequestStackAtomFamily(atomRuntime);
                const stack = waitingStacks(target);
                registry.mount(stack);
                yield* Deferred.await(stackReadSent);
                expect(registry.get(stack)).toMatchObject({ _tag: "Success", value: null });
                expect(registry.get(waitingStacks.answered(target))).toBe(false);
              }),
            ),
          ),
          Story.do("refresh open merged detail description after >60s", (state) =>
            Effect.scoped(
              Effect.gen(function* () {
                yield* Effect.acquireRelease(
                  Effect.sync(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })),
                  () => Effect.sync(() => vi.useRealTimers()),
                );

                const { atoms } = yield* makePullRequestAtoms(state);
                const registry = yield* Story.atomRegistry();
                const detail = atoms.detail({
                  environmentId: ORIGIN_HOST.environmentId,
                  input: {
                    projectId: ProjectId.make("project-1"),
                    repository: "acme/web",
                    number: 1,
                  },
                });
                const unmount = registry.mount(detail);
                yield* Effect.addFinalizer(() => Effect.sync(unmount));
                expect((yield* AtomRegistry.getResult(registry, detail)).body).toBe(
                  "Old description",
                );

                const changed = Latch.makeUnsafe();
                const stop = registry.subscribe(detail, (result) => {
                  if (AsyncResult.isSuccess(result) && result.value.body === "New description") {
                    changed.openUnsafe();
                  }
                });
                yield* Effect.addFinalizer(() => Effect.sync(stop));

                body = "New description";
                vi.advanceTimersByTime(60_000);
                yield* Effect.yieldNow;
                expect(detailReads).toBe(1);

                vi.advanceTimersByTime(5_000);
                yield* changed.await;
                expect(detailReads).toBe(2);
              }),
            ),
          ),
        );
      },
    );
  });

  describe("shared refresh streams, multi-client sync, scoped filtering, and linked-thread refreshes", () => {
    it.effect(
      "shares refresh streams across readers and clients, filters scoped refreshes, and narrows serving projects",
      () => {
        const p1 = ProjectId.make("project-1");
        const p2 = ProjectId.make("project-2");
        const p3 = ProjectId.make("project-3");
        const p4 = ProjectId.make("project-4");
        const ref1 = {
          projectId: p1,
          host: "github.example.com",
          repository: "acme/web",
          number: 1,
        };
        const ref2 = { ...ref1, number: 2 };
        const crossRef = {
          projectId: p1,
          host: "github.example.com",
          repository: "external/oss",
          number: 9,
        };

        let title = "Original title";
        let prState: "open" | "closed" | "merged" = "open";
        let multiClientRevision = 0;
        let crossServingProject: ProjectId = p3;
        const counts = {
          detail1: 0,
          detail2: 0,
          crossDetail: 0,
          activity: 0,
          listP1: 0,
          listP2: 0,
          listP3: 0,
          listStats: 0,
          stack: 0,
          previewCard: 0,
        };
        const resetCounts = () => {
          for (const key of Object.keys(counts) as Array<keyof typeof counts>) counts[key] = 0;
        };
        let hub!: StreamHub<PullRequestRefreshSignalType>;
        const envId = ORIGIN_HOST.environmentId;

        const story = Story.make({
          name: "pr-refresh-streams-and-scoped-narrowing",
          hosts: [ORIGIN_HOST],
        });

        return story(
          Story.Host.configure(ORIGIN_HOST, "install shared refresh and query handlers", (host) => {
            hub = installRefreshStreamHub(host);
            host.setRpcHandler(
              WS_METHODS.pullRequestsSummary,
              replyOk(() => encodeSummary(makeSummary({ title, state: prState }))),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsDetail,
              replyOk((payload) => {
                const { number, repository } = payload as { number: number; repository: string };
                if (repository === crossRef.repository) {
                  counts.crossDetail += 1;
                  return encodeDetail(
                    makeDetail({
                      projectId: crossServingProject,
                      repository,
                      number,
                      state: "open",
                      observedAt: 100,
                    }),
                  );
                }
                if (number === 1) counts.detail1 += 1;
                else counts.detail2 += 1;
                return encodeDetail(makeDetail({ number, title, state: prState, observedAt: 100 }));
              }),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsActivity,
              replyOk(() => {
                counts.activity += 1;
                return encodeActivity(makeActivity());
              }),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsList,
              replyOk((payload) => {
                const { projectId } = payload as { projectId?: ProjectId };
                if (projectId === p1) counts.listP1 += 1;
                else if (projectId === p2) counts.listP2 += 1;
                else if (projectId === p3) counts.listP3 += 1;
                return encodeListResult(
                  makeListResult(
                    projectId === undefined ? [makeListEntry({ state: prState })] : [],
                  ),
                );
              }),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsListStats,
              replyOk(() => {
                counts.listStats += 1;
                return encodeListStatsResult({ stats: [] });
              }),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsStack,
              replyOk(() => {
                counts.stack += 1;
                return encodeStack(null);
              }),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsPreview,
              replyOk(() => {
                counts.previewCard += 1;
                return encodePreview(
                  makePreview({
                    projectId: crossServingProject,
                    repository: crossRef.repository,
                    number: crossRef.number,
                    title: "External OSS PR",
                    url: "https://github.example.com/external/oss/pull/9",
                  }),
                );
              }),
            );
            host.setRpcHandler(
              WS_METHODS.pullRequestsRunAction,
              replyOk((payload) => {
                const action = (payload as PullRequestActionInput).action;
                prState = action === "close" ? "closed" : action === "merge" ? "merged" : "open";
                multiClientRevision += 1;
                hub.push(multiClientRevision);
                return null;
              }),
            );
          }),
          Story.Client.registerBearer(ORIGIN_HOST),
          Story.Client.awaitConnected(ORIGIN_HOST),
          Story.do("share one refresh stream between independently created PR readers", (state) =>
            Effect.scoped(
              Effect.gen(function* () {
                const { atomRuntime, atoms } = yield* makePullRequestAtoms(state);
                const registry = yield* Story.atomRegistry();
                const target = { environmentId: envId, input: ref1 };
                const summary = createLinkedPullRequestSummaryAtomFamily(atomRuntime)(target);
                const detail = atoms.detail(target);
                for (const atom of [summary, detail]) {
                  registry.mount(atom);
                  expect((yield* AtomRegistry.getResult(registry, atom)).title).toBe(title);
                }
                yield* hub.awaitSubscription(1);
                hub.push(0);
                yield* AtomRegistry.getResult(
                  registry,
                  atoms.refreshes({ environmentId: envId, input: {} }),
                );
                expect(hub.subscriptionCount()).toBe(1);

                title = "Updated title";
                hub.push(1);
                yield* Story.awaitAtomSuccess(registry, summary, (value) => value.title === title);
                yield* Story.awaitAtomSuccess(registry, detail, (value) => value.title === title);
                expect(hub.subscriptionCount()).toBe(1);
              }),
            ),
          ),
          Story.do("propagate close, reopen, and merge to an untouched reader client", (state) =>
            Effect.scoped(
              Effect.gen(function* () {
                state.storage.queryCache.clear();
                const nextSub = hub.subscriptionCount() + 1;
                const writer = yield* makePullRequestAtoms(state);
                const writerRegistry = yield* Story.atomRegistry();
                const reader = yield* makePullRequestAtoms(state);
                const readerRegistry = yield* Story.atomRegistry();

                const target = { environmentId: envId, input: ACTION_REFERENCE };
                const detail = reader.atoms.detail(target);
                const summary = createLinkedPullRequestSummaryAtomFamily(
                  reader.atomRuntime,
                  reader.atoms.refreshes,
                )(target);
                const list = reader.atoms.list({
                  environmentId: envId,
                  input: { state: "all" },
                });
                yield* mountAndLoad(readerRegistry, [detail, summary, list]);
                yield* hub.awaitSubscription(nextSub);

                for (const [action, expected] of [
                  ["close", "closed"],
                  ["reopen", "open"],
                  ["merge", "merged"],
                ] as const) {
                  const result = yield* Effect.exit(
                    writer.atoms.runAction.run(writerRegistry, {
                      ...target,
                      input: { ...ACTION_REFERENCE, action },
                    }),
                  );
                  expect(Exit.isSuccess(result)).toBe(true);
                  yield* Story.awaitAtomSuccess(
                    readerRegistry,
                    detail,
                    (value) => value.state === expected,
                  );
                  yield* Story.awaitAtomSuccess(
                    readerRegistry,
                    summary,
                    (value) => value.state === expected,
                  );
                  yield* Story.awaitAtomSuccess(
                    readerRegistry,
                    list,
                    (value) => value.entries[0]?.state === expected,
                  );
                }
              }),
            ),
          ),
          Story.do("filter scoped turn, turn-pushed, mutation, and legacy signals", (state) =>
            Effect.scoped(
              Effect.gen(function* () {
                state.storage.queryCache.clear();
                prState = "open";
                resetCounts();
                hub.subscribedInputs.length = 0;
                const nextSub = hub.subscriptionCount() + 1;
                const { atoms } = yield* makePullRequestAtoms(state);
                const registry = yield* Story.atomRegistry();
                const mounted: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<object, unknown>>> =
                  [
                    atoms.detail({ environmentId: envId, input: ref1 }),
                    atoms.detail({ environmentId: envId, input: ref2 }),
                    atoms.activity({ environmentId: envId, input: ref1 }),
                    atoms.list({ environmentId: envId, input: { state: "open", projectId: p1 } }),
                    atoms.list({ environmentId: envId, input: { state: "open", projectId: p2 } }),
                    atoms.listStats({ environmentId: envId, input: { refs: [ref1] } }),
                  ];
                yield* mountAndLoad(registry, mounted);
                yield* hub.awaitSubscription(nextSub);
                const publishRefresh = makeRefreshStreamDriver(
                  hub,
                  registry,
                  atoms.refreshes({ environmentId: envId, input: {} }),
                );
                expect(hub.subscribedInputs).toEqual([{ scoped: true }]);
                expect(counts).toMatchObject({
                  detail1: 1,
                  detail2: 1,
                  activity: 1,
                  listP1: 1,
                  listP2: 1,
                  listStats: 1,
                });

                yield* publishRefresh(
                  { revision: 1, scope: { projectId: p1 }, reason: "turn" },
                  1,
                  mounted,
                );
                expect(counts).toMatchObject({
                  detail1: 2,
                  detail2: 2,
                  activity: 2,
                  listP1: 1,
                  listP2: 1,
                  listStats: 2,
                });

                yield* publishRefresh(
                  { revision: 2, scope: { projectId: p2 }, reason: "turn-pushed" },
                  2,
                  mounted,
                );
                expect(counts).toMatchObject({
                  detail1: 2,
                  detail2: 2,
                  activity: 2,
                  listP1: 1,
                  listP2: 2,
                  listStats: 2,
                });

                yield* publishRefresh(
                  {
                    revision: 3,
                    scope: {
                      projectId: p1,
                      projectIds: [p1],
                      repositories: [{ host: "github.example.com", repository: "acme/web" }],
                      reference: ref1,
                    },
                    reason: "mutation",
                  },
                  3,
                  mounted,
                );
                expect(counts).toMatchObject({
                  detail1: 3,
                  detail2: 2,
                  activity: 3,
                  listP1: 2,
                  listP2: 2,
                  listStats: 3,
                });

                yield* publishRefresh(4, 4, mounted);
                expect(counts).toMatchObject({
                  detail1: 4,
                  detail2: 3,
                  activity: 4,
                  listP1: 3,
                  listP2: 3,
                  listStats: 4,
                });
              }),
            ),
          ),
          Story.do("refresh sibling checkout lists and cross-project serving project p3", (state) =>
            Effect.scoped(
              Effect.gen(function* () {
                state.storage.queryCache.clear();
                resetCounts();
                crossServingProject = p3;
                const nextSub = hub.subscriptionCount() + 1;
                const { atoms } = yield* makePullRequestAtoms(state);
                const registry = yield* Story.atomRegistry();
                const mounted: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<object, unknown>>> =
                  [
                    atoms.list({ environmentId: envId, input: { state: "open", projectId: p1 } }),
                    atoms.list({ environmentId: envId, input: { state: "open", projectId: p2 } }),
                    atoms.list({ environmentId: envId, input: { state: "open", projectId: p3 } }),
                    atoms.detail({ environmentId: envId, input: crossRef }),
                    atoms.activity({ environmentId: envId, input: crossRef }),
                  ];
                yield* mountAndLoad(registry, mounted);
                yield* hub.awaitSubscription(nextSub);
                const publishRefresh = makeRefreshStreamDriver(
                  hub,
                  registry,
                  atoms.refreshes({ environmentId: envId, input: {} }),
                );

                yield* publishRefresh(
                  {
                    revision: 1,
                    scope: {
                      projectId: p1,
                      projectIds: [p1, p2],
                      repositories: [{ host: "github.example.com", repository: "acme/web" }],
                      reference: ref1,
                    },
                    reason: "mutation",
                  },
                  1,
                  mounted,
                );
                expect(counts).toMatchObject({
                  listP1: 2,
                  listP2: 2,
                  listP3: 1,
                  crossDetail: 1,
                  activity: 1,
                });

                yield* publishRefresh(
                  turnSignal(2, p3, "github.example.com", "acme/api"),
                  2,
                  mounted,
                );
                expect(counts).toMatchObject({
                  listP1: 2,
                  listP2: 2,
                  listP3: 1,
                  crossDetail: 2,
                  activity: 2,
                });
              }),
            ),
          ),
          Story.do(
            "narrow standalone stack and activity readers once detail or preview reveals serving project p2",
            (state) =>
              Effect.gen(function* () {
                crossServingProject = p2;
                for (const pair of ["stack-detail", "activity-preview"] as const) {
                  state.storage.queryCache.clear();
                  resetCounts();
                  yield* Effect.scoped(
                    Effect.gen(function* () {
                      const nextSub = hub.subscriptionCount() + 1;
                      const { atomRuntime, atoms } = yield* makePullRequestAtoms(state);
                      const registry = yield* Story.atomRegistry();
                      const standalone: Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>> =
                        pair === "stack-detail"
                          ? createPullRequestStackAtomFamily(
                              atomRuntime,
                              atoms.refreshes,
                            )({
                              environmentId: envId,
                              input: crossRef,
                            })
                          : atoms.activity({ environmentId: envId, input: crossRef });
                      const standaloneCount = () =>
                        pair === "stack-detail" ? counts.stack : counts.activity;
                      const revealerCount = () =>
                        pair === "stack-detail" ? counts.crossDetail : counts.previewCard;

                      yield* mountAndLoad(registry, [standalone]);
                      yield* hub.awaitSubscription(nextSub);
                      const publishRefresh = makeRefreshStreamDriver(
                        hub,
                        registry,
                        atoms.refreshes({ environmentId: envId, input: {} }),
                      );
                      expect(standaloneCount()).toBe(1);

                      yield* publishRefresh(
                        turnSignal(1, p2, "github.example.com", "acme/api"),
                        1,
                        [standalone],
                      );
                      expect(standaloneCount()).toBe(2);
                      yield* publishRefresh(
                        turnSignal(2, p4, "gitlab.example.com", "acme/ops"),
                        2,
                        [standalone],
                      );
                      expect(standaloneCount()).toBe(2);

                      const revealer: Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>> =
                        pair === "stack-detail"
                          ? atoms.detail({ environmentId: envId, input: crossRef })
                          : atoms.previewCard({ environmentId: envId, input: crossRef });
                      yield* mountAndLoad(registry, [revealer]);
                      expect(revealerCount()).toBe(1);

                      yield* publishRefresh(
                        turnSignal(3, p3, "github.example.com", "acme/other"),
                        3,
                        [standalone, revealer],
                      );
                      expect(standaloneCount()).toBe(2);
                      expect(revealerCount()).toBe(1);

                      yield* publishRefresh(
                        turnSignal(4, p2, "github.example.com", "acme/api"),
                        4,
                        [standalone, revealer],
                      );
                      expect(standaloneCount()).toBe(3);
                      expect(revealerCount()).toBe(2);
                    }),
                  );
                }
              }),
          ),
        );
      },
    );

    it.effect(
      "narrows alternate-routed linked summaries on fallback and shares linked-thread refresh streams across reconnect",
      () =>
        Effect.gen(function* () {
          const origin = Story.Host.define("environment-1", {
            label: "Origin",
            httpBaseUrl: "https://origin.example.test",
            capabilities: { repositoryIdentity: true, linkedThreadRefreshes: true },
          });

          const p1 = ProjectId.make("project-1");
          const p2 = ProjectId.make("project-2");
          const p3 = ProjectId.make("project-3");
          const p4 = ProjectId.make("project-4");
          const crossRef = {
            projectId: p1,
            host: "github.example.com",
            repository: "external/oss",
            number: 9,
          };

          let alternateAvailable = true;
          let alternateReads = 0;
          let originReads = 0;
          const prReads = yield* Queue.unbounded<void>();
          const issueReads = yield* Queue.unbounded<void>();
          let hub!: StreamHub<PullRequestRefreshSignalType>;
          let linkHub!: StreamHub<number>;
          const envId = origin.environmentId;

          const story = Story.make({
            name: "pr-routed-summary-narrowing-and-linked-thread-stream",
            hosts: [origin, LOCAL_HOST],
          });

          return yield* story(
            Story.Host.configure(
              origin,
              "install origin summary, refresh, and linked-thread handlers",
              (host) => {
                hub = installRefreshStreamHub(host);
                linkHub = installStreamHub<number>(
                  host,
                  WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes,
                  (revision) => revision,
                );
                host.setRpcHandler(
                  WS_METHODS.pullRequestsRouting,
                  replyOk(() =>
                    encodeRoutingResult(
                      makeRoutingResult({
                        host: "github.example.com",
                        viewer: "maria",
                        accountId: "123",
                        projectTitle: "Origin checkout P2",
                        workspaceRoot: "/srv/p2",
                      }),
                    ),
                  ),
                );
                host.setRpcHandler(
                  WS_METHODS.pullRequestsSummary,
                  replyOk(() => {
                    originReads += 1;
                    return encodeSummary(
                      makeSummary({
                        projectId: p2,
                        repository: crossRef.repository,
                        number: crossRef.number,
                        state: "open",
                        observedAt: 200 + originReads,
                      }),
                    );
                  }),
                );
                host.setRpcHandler(
                  WS_METHODS.pullRequestsReportState,
                  replyOk(() => null),
                );
                host.setRpcHandler(
                  WS_METHODS.pullRequestsLinkedThreads,
                  replyOk(() => {
                    Queue.offerUnsafe(prReads, undefined);
                    return encodeLinkedThreads({ threads: [] });
                  }),
                );
                host.setRpcHandler(
                  WS_METHODS.issuesLinkedThreads,
                  replyOk(() => {
                    Queue.offerUnsafe(issueReads, undefined);
                    return encodeIssueLinkedThreads({ threads: [] });
                  }),
                );
              },
            ),
            Story.Host.configure(LOCAL_HOST, "install local alternate summary handler", (host) => {
              host.setRpcHandler(
                WS_METHODS.pullRequestsRoutingIdentity,
                replyOk(() =>
                  encodeRoutingIdentity(
                    makeRoutingIdentity({
                      host: "github.example.com",
                      viewer: "maria",
                      accountId: "123",
                    }),
                  ),
                ),
              );
              host.setRpcHandler(WS_METHODS.pullRequestsSummary, ({ socket, request }) =>
                Effect.sync(() => {
                  if (alternateAvailable) {
                    alternateReads += 1;
                    socket.sendExitSuccess(
                      request.id,
                      encodeSummary(
                        makeSummary({
                          projectId: ProjectId.make("local-project"),
                          repository: crossRef.repository,
                          number: crossRef.number,
                          state: "open",
                          observedAt: 100 + alternateReads,
                        }),
                      ),
                    );
                    return;
                  }
                  socket.sendExitFail(
                    request.id,
                    encodePrError(
                      new PullRequestOperationError({
                        operation: "summary",
                        detail: "alternate unavailable",
                      }),
                    ),
                  );
                }),
              );
            }),
            Story.Client.registerBearer(origin),
            Story.Client.registerBearer(LOCAL_HOST),
            Story.Client.awaitConnected(origin),
            Story.Client.awaitConnected(LOCAL_HOST),
            Story.do(
              "keep alternate-routed linked summaries refreshable and narrow on origin fallback",
              (state) =>
                Effect.scoped(
                  Effect.gen(function* () {
                    yield* setRoutingPermission(state, envId, "read-write");
                    yield* setRoutingPermission(state, LOCAL_HOST.environmentId, "read-write");
                    const { atomRuntime, atoms } = yield* makePullRequestAtoms(state);
                    const registry = yield* Story.atomRegistry();
                    const summaryAtom = createLinkedPullRequestSummaryAtomFamily(
                      atomRuntime,
                      atoms.refreshes,
                    )({ environmentId: envId, input: crossRef });
                    yield* mountAndLoad(registry, [summaryAtom]);
                    expect(valueOf(registry, summaryAtom).projectId).toBe(p1);
                    yield* hub.awaitSubscription(1);
                    const publishRefresh = makeRefreshStreamDriver(
                      hub,
                      registry,
                      atoms.refreshes({ environmentId: envId, input: {} }),
                    );
                    expect(alternateReads).toBe(1);
                    expect(originReads).toBe(0);

                    yield* publishRefresh(turnSignal(1, p2, "github.example.com", "acme/api"), 1, [
                      summaryAtom,
                    ]);
                    expect(alternateReads).toBe(2);
                    yield* publishRefresh(turnSignal(2, p4, "gitlab.example.com", "acme/ops"), 2, [
                      summaryAtom,
                    ]);
                    expect(alternateReads).toBe(2);

                    alternateAvailable = false;
                    yield* publishRefresh(turnSignal(3, p2, "github.example.com", "acme/api"), 3, [
                      summaryAtom,
                    ]);
                    expect(originReads).toBe(1);
                    expect(valueOf(registry, summaryAtom).projectId).toBe(p2);

                    yield* publishRefresh(
                      turnSignal(4, p3, "github.example.com", "acme/other"),
                      4,
                      [summaryAtom],
                    );
                    expect(originReads).toBe(1);
                    yield* publishRefresh(turnSignal(5, p2, "github.example.com", "acme/api"), 5, [
                      summaryAtom,
                    ]);
                    expect(originReads).toBe(2);
                  }),
                ),
            ),
            Story.do(
              "share linked-thread refresh stream across PR and issue atoms, dedup, reconnect, and ref-scope PR refreshes",
              (state) =>
                Effect.scoped(
                  Effect.gen(function* () {
                    yield* setRoutingPermission(state, envId, "off");
                    const { atomRuntime, atoms: pullRequests } = yield* makePullRequestAtoms(state);
                    const issues = createIssueEnvironmentAtoms(atomRuntime);
                    const sessions = createEnvironmentSessionAtoms(atomRuntime);
                    const registry = yield* Story.atomRegistry();

                    const configAtom = sessions.initialConfigValueAtom(envId);
                    registry.mount(configAtom);
                    yield* Story.awaitAtom(
                      registry,
                      configAtom,
                      (config) => config?.environment.capabilities.linkedThreadRefreshes === true,
                    );

                    const prLinkedAtom = pullRequests.linkedThreads({
                      environmentId: envId,
                      input: ACTION_REFERENCE,
                    });
                    const issueLinkedAtom = issues.linkedThreads({
                      environmentId: envId,
                      input: {
                        tracker: IssueTrackerKind.make("github"),
                        host: "github.com",
                        scope: "acme/web",
                        key: "42",
                      },
                    });
                    registry.mount(prLinkedAtom);
                    registry.mount(issueLinkedAtom);

                    yield* Queue.take(prReads);
                    yield* Queue.take(issueReads);
                    yield* linkHub.awaitSubscription(1);
                    expect(linkHub.subscriptionCount()).toBe(1);

                    linkHub.push(1);
                    yield* Queue.take(prReads);
                    yield* Queue.take(issueReads);
                    expect(linkHub.subscriptionCount()).toBe(1);

                    // Re-emitting config snapshot and duplicate revision 1 within the same session must not refetch.
                    const host = state.host(origin);
                    host.pushServerConfig({
                      version: 1,
                      type: "snapshot",
                      config: host.serverConfig,
                    });
                    linkHub.push(1);
                    yield* yieldTurns(8);
                    expect(yield* Queue.size(prReads)).toBe(0);
                    expect(yield* Queue.size(issueReads)).toBe(0);

                    // Reconnect resets session dedup so revision 1 refreshes both queries again.
                    const subsBeforeReconnect = hub.subscriptionCount();
                    host.dropSockets();
                    yield* state.awaitState(
                      envId,
                      (connectionState) => connectionState.phase === "backoff",
                      "backoff after drop",
                    );
                    yield* TestClock.adjust("2 seconds");
                    yield* state.awaitState(
                      envId,
                      (connectionState) =>
                        connectionState.phase === "connected" && connectionState.generation >= 2,
                      "reconnected gen >= 2",
                    );
                    yield* linkHub.awaitSubscription(2);
                    yield* Queue.take(prReads);
                    yield* Queue.take(issueReads);
                    expect(linkHub.subscriptionCount()).toBe(2);

                    linkHub.push(1);
                    yield* Queue.take(prReads);
                    yield* Queue.take(issueReads);
                    yield* yieldTurns(4);
                    expect(yield* Queue.size(prReads)).toBe(0);
                    expect(yield* Queue.size(issueReads)).toBe(0);

                    // Ref-scoped PR refresh ignores other PRs and updates only this PR's linked threads.
                    yield* hub.awaitSubscription(subsBeforeReconnect + 1);
                    const publishRefresh = makeRefreshStreamDriver(
                      hub,
                      registry,
                      pullRequests.refreshes({ environmentId: envId, input: {} }),
                    );
                    const mounted = [prLinkedAtom, issueLinkedAtom];

                    yield* publishRefresh(
                      {
                        revision: 1,
                        scope: {
                          projectId: ACTION_REFERENCE.projectId,
                          reference: { ...ACTION_REFERENCE, number: 2 },
                        },
                        reason: "mutation",
                      },
                      1,
                      mounted,
                    );
                    expect(yield* Queue.size(prReads)).toBe(0);
                    expect(yield* Queue.size(issueReads)).toBe(0);

                    yield* publishRefresh(
                      {
                        revision: 2,
                        scope: {
                          projectId: ACTION_REFERENCE.projectId,
                          reference: ACTION_REFERENCE,
                        },
                        reason: "mutation",
                      },
                      2,
                      mounted,
                    );
                    yield* Queue.take(prReads);
                    expect(yield* Queue.size(prReads)).toBe(0);
                    expect(yield* Queue.size(issueReads)).toBe(0);
                  }),
                ),
            ),
          );
        }),
    );
  });
});
