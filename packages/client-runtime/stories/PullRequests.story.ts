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
import * as Stream from "effect/Stream";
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
import { FakeWebSocket, type FakeHost } from "../testkit/FakeHost.ts";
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

const ACTION_REFERENCE = {
  projectId: ProjectId.make("project-1"),
  host: "github.example.com",
  repository: "acme/web",
  number: 1,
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
  projectId: ACTION_REFERENCE.projectId,
  repository: ACTION_REFERENCE.repository,
  number: ACTION_REFERENCE.number,
  title: "Ship it",
  url: "https://github.example.com/acme/web/pull/1",
  state: "open",
  isDraft: false,
  headBranch: "feature",
  baseBranch: "main",
  updatedAt: "2026-10-27T09:00:00Z",
  observedAt: 100,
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
    reviewers: {
      request: true,
      listCandidates: true,
    },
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
  projectId: ACTION_REFERENCE.projectId,
  projectTitle: "Web",
  workspaceRoot: "/srv/source/repo",
  repository: ACTION_REFERENCE.repository,
  number: ACTION_REFERENCE.number,
  title: "Ship it",
  body: "Initial body",
  url: "https://github.example.com/acme/web/pull/1",
  author: null,
  state: "open",
  isDraft: false,
  mergeability: "unknown",
  additions: 0,
  deletions: 0,
  changedFiles: 1,
  headBranch: "feature",
  baseBranch: "main",
  createdAt: "2026-10-27T08:00:00Z",
  updatedAt: "2026-10-27T09:00:00Z",
  observedAt: 100,
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [],
  mergeCapabilities: {
    merge: true,
    squash: true,
    rebase: true,
  },
  ...overrides,
});

const makePreview = (overrides: Partial<PullRequestPreview> = {}): PullRequestPreview => ({
  projectId: ACTION_REFERENCE.projectId,
  repository: ACTION_REFERENCE.repository,
  number: ACTION_REFERENCE.number,
  title: "Ship it",
  url: "https://github.example.com/acme/web/pull/1",
  author: null,
  state: "open",
  isDraft: false,
  createdAt: "2026-10-27T08:00:00Z",
  updatedAt: "2026-10-27T09:00:00Z",
  observedAt: 100,
  ...overrides,
});

const makeListEntry = (overrides: Partial<PullRequestListEntry> = {}): PullRequestListEntry => ({
  provider: SourceControlProviderKind.make("github"),
  host: ACTION_REFERENCE.host,
  projectId: ACTION_REFERENCE.projectId,
  projectTitle: "Web",
  repository: ACTION_REFERENCE.repository,
  number: ACTION_REFERENCE.number,
  title: "Ship it",
  url: "https://github.example.com/acme/web/pull/1",
  author: null,
  headBranch: "feature",
  baseBranch: "main",
  state: "open",
  isDraft: false,
  mergeability: "unknown",
  additions: 0,
  deletions: 0,
  createdAt: "2026-10-27T08:00:00Z",
  updatedAt: "2026-10-27T09:00:00Z",
  observedAt: 100,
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
  layers: [
    {
      number: 1,
      headBranch: "feature",
      state: "open",
    },
  ],
  ...overrides,
});

const ACTION_REPLY: PullRequestSummary = makeSummary({
  state: "merged",
  isDraft: false,
  updatedAt: "2026-10-27T10:00:00Z",
  observedAt: 200,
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

const makeScopedRegistry = (options?: Parameters<typeof AtomRegistry.make>[0]) =>
  Effect.acquireRelease(
    Effect.sync(() => AtomRegistry.make(options)),
    (registry) => Effect.sync(() => registry.dispose()),
  );

const setRoutingPermission = Effect.fn("PullRequestStory.setRoutingPermission")(function* (
  state: Story.ClientStoryState,
  environmentId: EnvironmentId,
  permission: PullRequestRoutingPermission,
) {
  const entries = yield* SubscriptionRef.get(state.registry().entries);
  const entry = entries.get(environmentId);
  if (entry === undefined) {
    throw new Error(`Environment '${environmentId}' is not registered`);
  }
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
  host.setRpcHandler(WS_METHODS.pullRequestsSubscribeRefreshes, ({ interrupted }) =>
    Deferred.await(interrupted).pipe(Effect.ensuring(Effect.void)),
  );
};

interface RefreshStreamHub {
  readonly subscribed: Deferred.Deferred<void>;
  readonly subscribedInputs: Array<unknown>;
  readonly subscriptionCount: () => number;
  readonly push: (signal: PullRequestRefreshSignalType) => void;
}

const installRefreshStreamHub = (host: FakeHost): RefreshStreamHub => {
  const subscribed = Deferred.makeUnsafe<void>();
  const subscribedInputs: Array<unknown> = [];
  const active = new Map<FakeWebSocket, Set<string | number>>();
  let subscriptions = 0;

  host.setRpcHandler(
    WS_METHODS.pullRequestsSubscribeRefreshes,
    ({ socket, request, interrupted }) => {
      subscriptions += 1;
      subscribedInputs.push(request.payload);
      let reqIds = active.get(socket);
      if (reqIds === undefined) {
        reqIds = new Set();
        active.set(socket, reqIds);
      }
      reqIds.add(request.id);
      return Deferred.succeed(subscribed, undefined).pipe(
        Effect.andThen(Deferred.await(interrupted)),
        Effect.ensuring(
          Effect.sync(() => {
            active.get(socket)?.delete(request.id);
            if (active.get(socket)?.size === 0) active.delete(socket);
          }),
        ),
      );
    },
  );

  return {
    subscribed,
    subscribedInputs,
    subscriptionCount: () => subscriptions,
    push: (signal) => {
      const encoded = encodeRefreshSignal(signal);
      for (const [socket, reqIds] of active) {
        if (socket.readyState !== FakeWebSocket.OPEN) continue;
        for (const reqId of reqIds) {
          socket.sendChunk(reqId, [encoded]);
        }
      }
    },
  };
};

const makeRefreshStreamDriver = (
  hub: RefreshStreamHub,
  registry: AtomRegistry.AtomRegistry,
  refreshesAtom: Atom.Atom<AsyncResult.AsyncResult<number, unknown>>,
) => {
  const awaitRefreshRevision = (expectedRevision: number) =>
    Effect.callback<void>((resume) => {
      if (AsyncResult.getOrElse(registry.get(refreshesAtom), () => 0) >= expectedRevision) {
        resume(Effect.void);
        return;
      }
      const cancel = registry.subscribe(refreshesAtom, (result) => {
        if (AsyncResult.getOrElse(result, () => 0) >= expectedRevision) {
          cancel();
          resume(Effect.void);
        }
      });
      return Effect.sync(cancel);
    });
  const flushRegistry = Effect.callback<void>((resume) => {
    registry.schedulerAsync.makeDispatcher().scheduleTask(() => resume(Effect.void), 0);
  });
  const awaitAtomSettled = (atom: Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>) =>
    Effect.callback<void>((resume) => {
      const current = registry.get(atom);
      if (current._tag !== "Initial" && !current.waiting) {
        resume(Effect.void);
        return;
      }
      const cancel = registry.subscribe(atom, (result) => {
        if (result._tag !== "Initial" && !result.waiting) {
          cancel();
          resume(Effect.void);
        }
      });
      return Effect.sync(cancel);
    });
  return (
    signal: PullRequestRefreshSignalType,
    expectedRevision: number,
    mountedAtoms: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>>,
  ) =>
    Effect.gen(function* () {
      hub.push(signal);
      yield* awaitRefreshRevision(expectedRevision);
      yield* flushRegistry;
      for (const atom of mountedAtoms) {
        yield* awaitAtomSettled(atom);
      }
    });
};

const awaitAtomSettled = (
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>,
) =>
  Effect.callback<void>((resume) => {
    const current = registry.get(atom);
    if (current._tag !== "Initial" && !current.waiting) {
      resume(Effect.void);
      return;
    }
    const cancel = registry.subscribe(atom, (result) => {
      if (result._tag !== "Initial" && !result.waiting) {
        cancel();
        resume(Effect.void);
      }
    });
    return Effect.sync(cancel);
  });

const awaitAtomMatch = <A>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<A>,
  predicate: (value: A) => boolean,
) =>
  AtomRegistry.toStream(registry, atom).pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

describe("Spec: Pull Requests Routing, Mutations, Optimistic State, Persistence, and Scoped Refreshes", () => {
  describe("cross-environment routing, permissions, and SSH profile verification", () => {
    it.effect.each([
      "prefers the local environment with the same github account",
      "falls back before mutation when the local account differs",
      "never retries an ambiguous mutation failure",
      "returns a fast local source read without checking alternate identities",
      "keeps single-environment requests free of identity lookups",
      "keeps a local origin ahead of another local environment",
      "keeps mutations on an old origin server without retrying them",
      "skips an old alternate server before dispatching a mutation",
      "returns a successful mutation when source invalidation stalls",
      "does not dispatch after routing permission is revoked during the probe",
      "keeps mutations on the origin when the alternate is disabled",
      "does not dispatch after the alternate is disabled during the probe",
      "preserves a local source account rejection when alternate accounts differ",
    ] as const)("%s", (scenario) => {
      const stalls = scenario === "returns a successful mutation when source invalidation stalls";
      const switchedAccount =
        scenario === "preserves a local source account rejection when alternate accounts differ";
      const mismatch =
        scenario === "falls back before mutation when the local account differs" || switchedAccount;
      const ambiguous = scenario === "never retries an ambiguous mutation failure";
      const reading =
        scenario === "returns a fast local source read without checking alternate identities";
      const single = scenario === "keeps single-environment requests free of identity lookups";
      const localOrigin =
        scenario === "keeps a local origin ahead of another local environment" ||
        switchedAccount ||
        reading;
      const oldOrigin =
        scenario === "keeps mutations on an old origin server without retrying them";
      const oldAlternate =
        scenario === "skips an old alternate server before dispatching a mutation";
      const disabled = scenario === "keeps mutations on the origin when the alternate is disabled";
      const disabledDuringProbe =
        scenario === "does not dispatch after the alternate is disabled during the probe";
      const revokedDuringProbe =
        scenario === "does not dispatch after routing permission is revoked during the probe";

      const origin = Story.Host.define("environment-1", {
        label: "Origin environment",
        httpBaseUrl: localOrigin ? "http://localhost:3774" : "https://origin.example.test",
      });
      const local = Story.Host.define("local-environment", {
        label: "Local environment",
        httpBaseUrl: "http://localhost:3773",
      });

      const calls: Array<string> = [];
      const inputs: Array<unknown> = [];
      const localIdentityInputs: Array<unknown> = [];
      const summaryAllowStale: Array<boolean | undefined> = [];
      const invalidationStalled = Deferred.makeUnsafe<void>();
      const midProbeArrived = Deferred.makeUnsafe<void>();
      const midProbeRelease = Deferred.makeUnsafe<void>();

      const failure = new PullRequestOperationError({
        operation: switchedAccount ? "routeIdentity" : "runAction",
        detail: "connection lost after dispatch",
      });

      const wireHost = (host: FakeHost, isLocalHost: boolean) => {
        const name = isLocalHost ? "local" : "origin";
        host.setRpcHandler(
          isLocalHost ? WS_METHODS.pullRequestsRoutingIdentity : WS_METHODS.pullRequestsRouting,
          ({ socket, request }) =>
            Effect.gen(function* () {
              if (isLocalHost) localIdentityInputs.push(request.payload);
              calls.push(`${name}:identity`);
              if (isLocalHost && (disabledDuringProbe || revokedDuringProbe)) {
                yield* Deferred.succeed(midProbeArrived, undefined);
                yield* Deferred.await(midProbeRelease);
              }
              if ((!isLocalHost && oldOrigin) || (isLocalHost && oldAlternate)) {
                socket.sendExitDie(
                  request.id,
                  `Unknown request tag: ${WS_METHODS.pullRequestsRouting}`,
                );
                return;
              }
              if (isLocalHost) {
                socket.sendExitSuccess(
                  request.id,
                  encodeRoutingIdentity(
                    makeRoutingIdentity({ accountId: mismatch ? "456" : "123" }),
                  ),
                );
              } else {
                socket.sendExitSuccess(
                  request.id,
                  encodeRoutingResult(makeRoutingResult({ accountId: "123" })),
                );
              }
            }),
        );
        host.setRpcHandler(WS_METHODS.pullRequestsRunAction, ({ socket, request }) =>
          Effect.sync(() => {
            calls.push(`${name}:mutation`);
            inputs.push(request.payload);
            const payload = request.payload as { expectedAccountId?: string };
            if (!isLocalHost && switchedAccount && payload.expectedAccountId === "123") {
              socket.sendExitFail(request.id, encodePrError(failure));
              return;
            }
            if (isLocalHost && ambiguous) {
              socket.sendExitFail(request.id, encodePrError(failure));
              return;
            }
            socket.sendExitSuccess(request.id, null);
          }),
        );
        host.setRpcHandler(WS_METHODS.pullRequestsSummary, ({ socket, request }) =>
          Effect.sync(() => {
            calls.push(`${name}:read`);
            const payload = request.payload as { allowStale?: boolean };
            summaryAllowStale.push(payload.allowStale);
            if (isLocalHost) {
              socket.sendExitFail(request.id, encodePrError(failure));
              return;
            }
            socket.sendExitSuccess(request.id, encodeSummary(makeSummary({ number: 7 })));
          }),
        );
        host.setRpcHandler(WS_METHODS.pullRequestsInvalidate, ({ socket, request, interrupted }) =>
          Effect.gen(function* () {
            calls.push(`${name}:invalidate`);
            if (!isLocalHost && stalls) {
              yield* Deferred.succeed(invalidationStalled, undefined);
              yield* Deferred.await(interrupted).pipe(Effect.ensuring(Effect.void));
              return;
            }
            socket.sendExitSuccess(request.id, null);
          }),
        );
      };

      const story = Story.make({
        name: `pr-routing:${scenario}`,
        hosts: single ? [origin] : [origin, local],
      });

      return story(
        Story.Host.configure(origin, "install PR routing handlers", (h) => wireHost(h, false)),
        !single &&
          Story.Host.configure(local, "install local PR routing handlers", (h) =>
            wireHost(h, true),
          ),
        Story.Client.registerBearer(origin),
        !single && Story.Client.registerBearer(local),
        Story.Client.awaitConnected(origin),
        !single && Story.Client.awaitConnected(local),
        Story.do("configure routing permissions and run routed request", (state) =>
          Effect.gen(function* () {
            yield* setRoutingPermission(state, origin.environmentId, "read-write");
            if (!single) {
              yield* setRoutingPermission(state, local.environmentId, "read-write");
            }
            if (disabled) {
              yield* state.registry().setEnabled(local.environmentId, false);
            }

            const { atomRuntime } = yield* makePullRequestAtoms(state);
            const registry = yield* makeScopedRegistry();

            const input = {
              projectId: ProjectId.make("project-1"),
              host: "github.com",
              repository: "acme/web",
              number: 7,
              action: "merge" as const,
            };
            const route = createPullRequestRouter();
            const routed = runRoutedOn(
              state,
              atomRuntime,
              registry,
              origin.environmentId,
              reading
                ? route(WS_METHODS.pullRequestsSummary, input)
                : route(WS_METHODS.pullRequestsRunAction, input),
            ).pipe(Effect.result);

            let result;
            if (stalls) {
              const fiber = yield* Effect.forkChild(routed);
              yield* Deferred.await(invalidationStalled);
              yield* TestClock.adjust("1 second");
              yield* Effect.yieldNow;
              result = yield* Fiber.join(fiber);
            } else if (disabledDuringProbe || revokedDuringProbe) {
              const fiber = yield* Effect.forkChild(routed);
              yield* Deferred.await(midProbeArrived);
              if (disabledDuringProbe) {
                yield* state.registry().setEnabled(local.environmentId, false);
              } else {
                yield* setRoutingPermission(state, local.environmentId, "off");
              }
              yield* Deferred.succeed(midProbeRelease, undefined);
              result = yield* Fiber.join(fiber);
            } else {
              result = yield* routed;
            }

            for (const payload of localIdentityInputs) {
              expect(payload).toEqual({ host: "github.com" });
            }
            if (reading) {
              expect(summaryAllowStale).toEqual([false]);
            }

            if (switchedAccount) {
              expect(result).toMatchObject({ _tag: "Failure", failure });
              expect(calls.filter((call) => call.endsWith(":mutation"))).toEqual([
                "origin:mutation",
              ]);
              expect(inputs).toEqual([{ ...input, expectedAccountId: "123" }]);
            } else if (ambiguous) {
              expect(result).toMatchObject({ _tag: "Failure", failure });
              expect(calls.filter((call) => call.endsWith(":mutation"))).toEqual([
                "local:mutation",
              ]);
            } else {
              expect(result._tag).toBe("Success");
              if (single || disabled) {
                expect(calls.filter((call) => !call.endsWith(":invalidate"))).toEqual([
                  "origin:mutation",
                ]);
              } else if (reading) {
                expect(calls).toEqual(["origin:read"]);
              } else if (
                mismatch ||
                localOrigin ||
                oldOrigin ||
                oldAlternate ||
                revokedDuringProbe ||
                disabledDuringProbe
              ) {
                expect(calls.filter((call) => call.endsWith(":mutation"))).toEqual([
                  "origin:mutation",
                ]);
              } else {
                expect(calls.filter((call) => call.endsWith(":mutation"))).toEqual([
                  "local:mutation",
                ]);
                expect(calls).toContain("origin:invalidate");
                expect(inputs).toEqual([{ ...input, expectedAccountId: "123" }]);
              }
            }
          }),
        ),
      );
    });

    it.effect.each([
      { probe: "origin", cancelled: "first" },
      { probe: "origin", cancelled: "waiter" },
      { probe: "alternate", cancelled: "first" },
      { probe: "alternate", cancelled: "waiter" },
    ] as const)(
      "preserves a shared $probe probe's other reader when the $cancelled cancels",
      ({ probe, cancelled }) => {
        const origin = Story.Host.define("environment-1", {
          label: "Origin",
          httpBaseUrl: "https://origin.example.test",
        });
        const local = Story.Host.define("local-environment", {
          label: "Local",
          httpBaseUrl: "http://localhost:3773",
        });
        const started = Deferred.makeUnsafe<void>();
        const release = Deferred.makeUnsafe<void>();
        const secondOriginProbeDone = Deferred.makeUnsafe<void>();
        let probes = 0;
        let originProbes = 0;
        const summary = makeSummary({ number: 7 });

        const story = Story.make({
          name: `pr-shared-probe-${probe}-${cancelled}`,
          hosts: [origin, local],
        });

        return story(
          Story.Host.configure(origin, "install origin probe handler", (host) => {
            host.setRpcHandler(WS_METHODS.pullRequestsRouting, ({ socket, request }) =>
              Effect.gen(function* () {
                originProbes += 1;
                if (probe === "origin") {
                  probes += 1;
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(release);
                }
                socket.sendExitSuccess(request.id, encodeRoutingResult(makeRoutingResult()));
                if (probe === "alternate" && originProbes === 2) {
                  yield* Deferred.succeed(secondOriginProbeDone, undefined);
                }
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsSummary, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitSuccess(request.id, encodeSummary(summary));
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsReportState, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitSuccess(request.id, null);
              }),
            );
          }),
          Story.Host.configure(local, "install alternate probe handler", (host) => {
            host.setRpcHandler(WS_METHODS.pullRequestsRoutingIdentity, ({ socket, request }) =>
              Effect.gen(function* () {
                if (probe === "alternate") {
                  probes += 1;
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(release);
                }
                socket.sendExitSuccess(request.id, encodeRoutingIdentity(makeRoutingIdentity()));
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsSummary, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitSuccess(request.id, encodeSummary(summary));
              }),
            );
          }),
          Story.Client.registerBearer(origin),
          Story.Client.registerBearer(local),
          Story.Client.awaitConnected(origin),
          Story.Client.awaitConnected(local),
          Story.do("exercise concurrent shared metadata probe cancellation", (state) =>
            Effect.gen(function* () {
              yield* setRoutingPermission(state, origin.environmentId, "read-write");
              yield* setRoutingPermission(state, local.environmentId, "read-write");
              const { atomRuntime } = yield* makePullRequestAtoms(state);
              const registry = yield* makeScopedRegistry();

              const read = () =>
                runRoutedOn(
                  state,
                  atomRuntime,
                  registry,
                  origin.environmentId,
                  createPullRequestRouter()(WS_METHODS.pullRequestsSummary, {
                    projectId: ProjectId.make("project-1"),
                    repository: "acme/web",
                    number: 7,
                  }),
                );

              const first = yield* Effect.forkChild(read());
              yield* Deferred.await(started);
              const waiter = yield* Effect.forkChild(read());
              if (probe === "alternate") {
                yield* Deferred.await(secondOriginProbeDone);
              }
              for (let i = 0; i < 8; i += 1) {
                yield* Effect.yieldNow;
              }
              yield* Fiber.interrupt(cancelled === "first" ? first : waiter);
              yield* Deferred.succeed(release, undefined);

              const survivor = yield* Fiber.join(cancelled === "first" ? waiter : first);
              expect(survivor.number).toBe(7);
              expect(probes).toBe(cancelled === "first" ? 2 : 1);

              const followUp = yield* read();
              expect(followUp.number).toBe(7);
              expect(probes).toBe(cancelled === "first" ? 3 : 2);
            }),
          ),
        );
      },
    );

    it.effect.each([
      "default",
      "origin-off",
      "destination-off",
      "read-only",
      "destination-disabled",
      "destination-unsupported",
    ] as const)(
      "preserves source requests when routing to another environment is blocked by %s",
      (permission) => {
        const origin = Story.Host.define("environment-1", {
          label: "Origin",
          httpBaseUrl: "https://origin.example.test",
        });
        const local = Story.Host.define("local-environment", {
          label: "Local",
          httpBaseUrl: "http://localhost:3773",
          ...(permission === "destination-unsupported"
            ? { orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1 }
            : {}),
        });
        const calls: Array<string> = [];
        const seenAllowStale: Array<boolean | undefined> = [];
        let alternateContacted = 0;
        const failure = new PullRequestOperationError({
          operation: "summary",
          detail: "source failed",
        });

        const story = Story.make({
          name: `pr-routing-blocked-${permission}`,
          hosts: [origin, local],
        });

        return story(
          Story.Host.configure(origin, "install source PR handlers", (host) => {
            host.setRpcHandler(WS_METHODS.pullRequestsSummary, ({ socket, request }) =>
              Effect.sync(() => {
                calls.push("source-read");
                seenAllowStale.push((request.payload as { allowStale?: boolean }).allowStale);
                socket.sendExitFail(request.id, encodePrError(failure));
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsRunAction, ({ socket, request }) =>
              Effect.sync(() => {
                calls.push("source-write");
                socket.sendExitSuccess(request.id, null);
              }),
            );
          }),
          Story.Host.configure(local, "guard untrusted alternate", (host) => {
            host.setRpcHandler(WS_METHODS.pullRequestsRoutingIdentity, ({ socket, request }) =>
              Effect.sync(() => {
                alternateContacted += 1;
                socket.sendExitSuccess(request.id, encodeRoutingIdentity(makeRoutingIdentity()));
              }),
            );
          }),
          Story.Client.registerBearer(origin),
          Story.Client.registerBearer(local),
          Story.Client.awaitConnected(origin),
          permission === "destination-unsupported"
            ? Story.Client.awaitPhase(local, "available")
            : Story.Client.awaitConnected(local),
          Story.do("apply permission gate and verify source-only execution", (state) =>
            Effect.gen(function* () {
              if (permission === "destination-unsupported") {
                const entries = yield* SubscriptionRef.get(state.registry().entries);
                expect(entries.get(local.environmentId)?.unsupportedReason).toBeDefined();
                yield* setRoutingPermission(state, origin.environmentId, "read-write");
                yield* setRoutingPermission(state, local.environmentId, "read-write");
              } else if (permission === "destination-disabled") {
                yield* setRoutingPermission(state, origin.environmentId, "read-write");
                yield* setRoutingPermission(state, local.environmentId, "read-write");
                yield* state.registry().setEnabled(local.environmentId, false);
              } else if (permission === "read-only") {
                yield* setRoutingPermission(state, origin.environmentId, "read");
                yield* setRoutingPermission(state, local.environmentId, "read");
              } else if (permission === "origin-off") {
                yield* setRoutingPermission(state, origin.environmentId, "off");
                yield* setRoutingPermission(state, local.environmentId, "read-write");
              } else if (permission === "destination-off") {
                yield* setRoutingPermission(state, origin.environmentId, "read-write");
                yield* setRoutingPermission(state, local.environmentId, "off");
              }

              const { atomRuntime } = yield* makePullRequestAtoms(state);
              const registry = yield* makeScopedRegistry();
              const ref = {
                projectId: ProjectId.make("project-1"),
                repository: "private/repo",
                number: 7,
              };
              const route = createPullRequestRouter();
              yield* runRoutedOn(
                state,
                atomRuntime,
                registry,
                origin.environmentId,
                Effect.gen(function* () {
                  if (permission !== "read-only") {
                    yield* route(WS_METHODS.pullRequestsSummary, ref).pipe(Effect.flip);
                  }
                  yield* route(WS_METHODS.pullRequestsRunAction, { ...ref, action: "merge" });
                }),
              );

              expect(alternateContacted).toBe(0);
              if (permission !== "read-only") {
                expect(seenAllowStale).toEqual([undefined]);
              }
              expect(calls).toEqual(
                permission === "read-only" ? ["source-write"] : ["source-read", "source-write"],
              );
            }),
          ),
        );
      },
    );

    it.effect.each(
      (["origin", "destination"] as const).flatMap((side) =>
        (["matching", "changed", "missing", "unavailable", "failed"] as const).map((stored) => ({
          side,
          stored,
        })),
      ),
    )(
      "checks the current $side SSH profile before routing with $stored storage",
      ({ side, stored }) => {
        const origin = Story.Host.define("environment-1", {
          label: "Origin",
          httpBaseUrl: "https://origin.example.test",
        });
        const alternate = Story.Host.define("local-environment", {
          label: "Alternate",
          httpBaseUrl: "https://alternate.example.test",
        });
        const sshHost = side === "origin" ? origin : alternate;
        const bearerHost = side === "origin" ? alternate : origin;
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

        const calls: Array<string> = [];
        const identity = makeRoutingResult();
        const alternateIdentity = makeRoutingIdentity();

        const story = Story.make({
          name: `pr-ssh-profile-${side}-${stored}`,
          hosts: [origin, alternate],
        });

        return story(
          Story.Host.configure(origin, "install origin SSH routing handlers", (host) => {
            host.setRpcHandler(WS_METHODS.pullRequestsRouting, ({ socket, request }) =>
              Effect.sync(() => {
                calls.push("source-probe");
                socket.sendExitSuccess(request.id, encodeRoutingResult(identity));
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsRunAction, ({ socket, request }) =>
              Effect.sync(() => {
                const payload = request.payload as { expectedAccountId?: string };
                if (payload.expectedAccountId !== undefined) {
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
                calls.push("source-write");
                socket.sendExitSuccess(request.id, null);
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsInvalidate, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitSuccess(request.id, null);
              }),
            );
          }),
          Story.Host.configure(alternate, "install alternate SSH routing handlers", (host) => {
            host.setRpcHandler(WS_METHODS.pullRequestsRoutingIdentity, ({ socket, request }) =>
              Effect.sync(() => {
                calls.push("alternate-probe");
                socket.sendExitSuccess(request.id, encodeRoutingIdentity(alternateIdentity));
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsRunAction, ({ socket, request }) =>
              Effect.sync(() => {
                calls.push("alternate-write");
                socket.sendExitSuccess(request.id, null);
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsInvalidate, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitSuccess(request.id, null);
              }),
            );
          }),
          Story.do("register SSH and bearer hosts", (state) =>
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
          Story.Client.awaitConnected(origin),
          Story.Client.awaitConnected(alternate),
          Story.do("mutate stored SSH profile state and route action", (state) =>
            Effect.gen(function* () {
              yield* setRoutingPermission(state, origin.environmentId, "read-write");
              yield* setRoutingPermission(state, alternate.environmentId, "read-write");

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

              const { atomRuntime } = yield* makePullRequestAtoms(state);
              const registry = yield* makeScopedRegistry();
              yield* runRoutedOn(
                state,
                atomRuntime,
                registry,
                origin.environmentId,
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
            }),
          ),
        );
      },
    );

    it.effect(
      "keeps source workspace metadata and reports draft state when an alternate answers a detail read",
      () => {
        const origin = Story.Host.define("environment-1", {
          label: "Origin",
          httpBaseUrl: "https://origin.example.test",
        });
        const local = Story.Host.define("local-environment", {
          label: "Local",
          httpBaseUrl: "http://localhost:3773",
        });
        const noted = Deferred.makeUnsafe<unknown>();

        const story = Story.make({
          name: "pr-routed-detail-metadata-and-report-state",
          hosts: [origin, local],
        });

        return story(
          Story.Host.configure(origin, "install origin handlers", (host) => {
            host.setRpcHandler(WS_METHODS.pullRequestsRouting, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitSuccess(
                  request.id,
                  encodeRoutingResult(
                    makeRoutingResult({
                      projectTitle: "source project",
                      workspaceRoot: "/srv/source/repo",
                    }),
                  ),
                );
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsDetail, ({ interrupted }) =>
              Deferred.await(interrupted).pipe(Effect.ensuring(Effect.void)),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsReportState, ({ socket, request }) =>
              Deferred.succeed(noted, request.payload).pipe(
                Effect.andThen(Effect.sync(() => socket.sendExitSuccess(request.id, null))),
              ),
            );
          }),
          Story.Host.configure(local, "install local detail handler", (host) => {
            host.setRpcHandler(WS_METHODS.pullRequestsRoutingIdentity, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitSuccess(request.id, encodeRoutingIdentity(makeRoutingIdentity()));
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsDetail, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitSuccess(
                  request.id,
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
                );
              }),
            );
          }),
          Story.Client.registerBearer(origin),
          Story.Client.registerBearer(local),
          Story.Client.awaitConnected(origin),
          Story.Client.awaitConnected(local),
          Story.do("read detail via router and verify metadata + reportState", (state) =>
            Effect.gen(function* () {
              yield* setRoutingPermission(state, origin.environmentId, "read-write");
              yield* setRoutingPermission(state, local.environmentId, "read-write");
              const { atomRuntime } = yield* makePullRequestAtoms(state);
              const registry = yield* makeScopedRegistry();

              const result = yield* runRoutedOn(
                state,
                atomRuntime,
                registry,
                origin.environmentId,
                createPullRequestRouter()(WS_METHODS.pullRequestsDetail, {
                  projectId: ProjectId.make("project-1"),
                  repository: "acme/web",
                  number: 7,
                }),
              );

              expect(result).toMatchObject({
                projectId: "project-1",
                projectTitle: "source project",
                workspaceRoot: "/srv/source/repo",
                title: "github title",
                state: "closed",
                isDraft: true,
                updatedAt: "2026-10-10T01:52:36Z",
              });
              expect(yield* Deferred.await(noted)).toEqual({
                reference: { projectId: "project-1", repository: "acme/web", number: 7 },
                state: "closed",
                isDraft: true,
              });
            }),
          ),
        );
      },
    );

    it.effect(
      "refreshes identity before writes and invalidates prior readers across router instances",
      () => {
        const origin = Story.Host.define("environment-1", {
          label: "Origin",
          httpBaseUrl: "https://origin.example.test",
        });
        const local = Story.Host.define("local-environment", {
          label: "Local",
          httpBaseUrl: "http://localhost:3773",
        });

        let originAccountId = "123";
        const mutations: Array<{ environment: string; expectedAccountId: string | undefined }> = [];
        const invalidations: Array<{ environment: string; input: unknown }> = [];
        const identities: Array<string> = [];

        const wireHost = (host: FakeHost, isLocalHost: boolean) => {
          const environment = isLocalHost ? "local" : "origin";
          host.setRpcHandler(
            isLocalHost ? WS_METHODS.pullRequestsRoutingIdentity : WS_METHODS.pullRequestsRouting,
            ({ socket, request }) =>
              Effect.sync(() => {
                identities.push(environment);
                if (isLocalHost) {
                  socket.sendExitSuccess(
                    request.id,
                    encodeRoutingIdentity(makeRoutingIdentity({ accountId: "123" })),
                  );
                } else {
                  socket.sendExitSuccess(
                    request.id,
                    encodeRoutingResult(makeRoutingResult({ accountId: originAccountId })),
                  );
                }
              }),
          );
          host.setRpcHandler(WS_METHODS.pullRequestsSummary, ({ socket, request, interrupted }) =>
            isLocalHost
              ? Effect.sync(() => {
                  socket.sendExitSuccess(request.id, encodeSummary(makeSummary({ number: 7 })));
                })
              : Deferred.await(interrupted).pipe(Effect.ensuring(Effect.void)),
          );
          host.setRpcHandler(WS_METHODS.pullRequestsReportState, ({ socket, request }) =>
            Effect.sync(() => {
              socket.sendExitSuccess(request.id, null);
            }),
          );
          host.setRpcHandler(WS_METHODS.pullRequestsRunAction, ({ socket, request }) =>
            Effect.sync(() => {
              const payload = request.payload as { expectedAccountId?: string };
              mutations.push({ environment, expectedAccountId: payload.expectedAccountId });
              socket.sendExitSuccess(request.id, null);
            }),
          );
          host.setRpcHandler(WS_METHODS.pullRequestsInvalidate, ({ socket, request }) =>
            Effect.sync(() => {
              invalidations.push({ environment, input: request.payload });
              socket.sendExitSuccess(request.id, null);
            }),
          );
        };

        const story = Story.make({
          name: "pr-routing-identity-refresh-and-invalidation-fanout",
          hosts: [origin, local],
        });

        return story(
          Story.Host.configure(origin, "install origin handlers", (h) => wireHost(h, false)),
          Story.Host.configure(local, "install local handlers", (h) => wireHost(h, true)),
          Story.Client.registerBearer(origin),
          Story.Client.registerBearer(local),
          Story.Client.awaitConnected(origin),
          Story.Client.awaitConnected(local),
          Story.do("read via alternate, switch origin account, write and invalidate", (state) =>
            Effect.gen(function* () {
              yield* setRoutingPermission(state, origin.environmentId, "read-write");
              yield* setRoutingPermission(state, local.environmentId, "read-write");
              const { atomRuntime } = yield* makePullRequestAtoms(state);
              const registry = yield* makeScopedRegistry();

              const reference = {
                projectId: ProjectId.make("project-1"),
                repository: "acme/web",
                number: 7,
              };
              const hostedReference = { ...reference, host: "github.com", allowStale: false };
              const route = createPullRequestRouter();

              yield* runRoutedOn(
                state,
                atomRuntime,
                registry,
                origin.environmentId,
                Effect.gen(function* () {
                  yield* route(WS_METHODS.pullRequestsSummary, reference);
                  originAccountId = "456";
                  yield* route(WS_METHODS.pullRequestsRunAction, { ...reference, action: "merge" });

                  expect(identities.filter((env) => env === "origin")).toHaveLength(2);
                  expect(mutations).toEqual([{ environment: "origin", expectedAccountId: "456" }]);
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

    it.effect("denies a routed write when only the origin has source-control permission", () => {
      const origin = Story.Host.define("environment-1", {
        label: "Origin",
        httpBaseUrl: "https://origin.example.test",
      });
      const local = Story.Host.define("local-environment", {
        label: "Local",
        httpBaseUrl: "http://localhost:3773",
        defaultScopes: [],
      });
      let writes = 0;

      const story = Story.make({
        name: "pr-routed-write-destination-scope-denial",
        hosts: [origin, local],
      });

      return story(
        Story.Host.configure(origin, "install origin handlers", (host) => {
          host.setRpcHandler(WS_METHODS.pullRequestsRouting, ({ socket, request }) =>
            Effect.sync(() => {
              socket.sendExitSuccess(request.id, encodeRoutingResult(makeRoutingResult()));
            }),
          );
          host.setRpcHandler(WS_METHODS.pullRequestsRunAction, ({ socket, request }) =>
            Effect.sync(() => {
              writes += 1;
              socket.sendExitSuccess(request.id, null);
            }),
          );
        }),
        Story.Host.configure(local, "install local handlers with zero scopes", (host) => {
          host.setGrantedScopes([]);
          host.setRpcHandler(WS_METHODS.pullRequestsRoutingIdentity, ({ socket, request }) =>
            Effect.sync(() => {
              socket.sendExitSuccess(request.id, encodeRoutingIdentity(makeRoutingIdentity()));
            }),
          );
          host.setRpcHandler(WS_METHODS.pullRequestsRunAction, ({ socket, request }) =>
            Effect.sync(() => {
              writes += 1;
              socket.sendExitSuccess(request.id, null);
            }),
          );
        }),
        Story.Client.registerBearer(origin),
        Story.Client.registerBearer(local),
        Story.Client.awaitConnected(origin),
        Story.Client.awaitConnected(local),
        Story.do("attempt routed write through real command permissions", (state) =>
          Effect.gen(function* () {
            yield* setRoutingPermission(state, origin.environmentId, "read-write");
            yield* setRoutingPermission(state, local.environmentId, "read-write");
            const { atomRuntime } = yield* makePullRequestAtoms(state);
            const registry = yield* makeScopedRegistry();

            const error = yield* runRoutedOn(
              state,
              atomRuntime,
              registry,
              origin.environmentId,
              createPullRequestRouter()(WS_METHODS.pullRequestsRunAction, {
                projectId: ProjectId.make("project"),
                repository: "acme/repo",
                number: 1,
                action: "merge",
              }),
            ).pipe(Effect.flip);

            expect(error._tag).toBe("EnvironmentAuthorizationError");
            expect(writes).toBe(0);
            expect(
              state.host(local).httpRequests.some((req) => req.pathname === "/api/auth/session"),
            ).toBe(true);
          }),
        ),
      );
    });
  });

  describe("quick merge safety, head pinning, action replies, and optimistic rollback", () => {
    it.effect.each(["closed", "draft", "permission", "stack", "method"] as const)(
      "rejects an unsafe quick merge with %s and keeps later actions running",
      (reason) => {
        const origin = Story.Host.define("environment-1", {
          label: "Origin",
          httpBaseUrl: "https://origin.example.test",
        });
        const calls: Array<string> = [];

        const story = Story.make({
          name: `pr-unsafe-quick-merge-${reason}`,
          hosts: [origin],
        });

        return story(
          Story.Host.configure(origin, "install detail, stack, and runAction handlers", (host) => {
            host.setRpcHandler(WS_METHODS.pullRequestsDetail, ({ socket, request }) =>
              Effect.sync(() => {
                const detail = makeDetail({
                  state: reason === "closed" ? "closed" : "open",
                  isDraft: reason === "draft",
                  capabilities: {
                    ...makeDetail().capabilities,
                    actions: ["merge"],
                    stackActions: true,
                  },
                  viewerPermissions: {
                    ...makeDetail().viewerPermissions,
                    actions: reason === "permission" ? [] : ["merge"],
                  },
                });
                socket.sendExitSuccess(request.id, encodeDetail(detail));
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsStack, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitSuccess(
                  request.id,
                  encodeStack(reason === "stack" ? makeStack() : null),
                );
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsRunAction, ({ socket, request }) =>
              Effect.sync(() => {
                calls.push((request.payload as PullRequestActionInput).action);
                socket.sendExitSuccess(request.id, null);
              }),
            );
          }),
          Story.Client.registerBearer(origin),
          Story.Client.awaitConnected(origin),
          Story.do("queue unsafe quick merge followed by close", (state) =>
            Effect.gen(function* () {
              const { atoms } = yield* makePullRequestAtoms(state);
              const registry = yield* makeScopedRegistry();
              const target = {
                environmentId: origin.environmentId,
                input: {
                  projectId: ProjectId.make("project-1"),
                  repository: "acme/web",
                  number: 1,
                },
              };
              const merge = yield* Effect.forkChild(
                Effect.exit(
                  atoms.runAction.run(registry, {
                    ...target,
                    input: {
                      ...target.input,
                      action: "merge",
                      resolveMergeMethod: () => {
                        if (reason === "method") throw new Error("No merge method is available.");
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
            }),
          ),
        );
      },
    );

    it.effect(
      "pins a quick merge to the head it judged mergeable unless the caller showed one",
      () => {
        const origin = Story.Host.define("environment-1", {
          label: "Origin",
          httpBaseUrl: "https://origin.example.test",
        });
        const pinned: Array<string | undefined> = [];

        const story = Story.make({
          name: "pr-quick-merge-head-pinning",
          hosts: [origin],
        });

        return story(
          Story.Host.configure(
            origin,
            "install mergeable detail and runAction handlers",
            (host) => {
              host.setRpcHandler(WS_METHODS.pullRequestsDetail, ({ socket, request }) =>
                Effect.sync(() => {
                  socket.sendExitSuccess(
                    request.id,
                    encodeDetail(
                      makeDetail({
                        state: "open",
                        isDraft: false,
                        headSha: "checked-head",
                      }),
                    ),
                  );
                }),
              );
              host.setRpcHandler(WS_METHODS.pullRequestsRunAction, ({ socket, request }) =>
                Effect.sync(() => {
                  pinned.push((request.payload as PullRequestActionInput).expectedHeadSha);
                  socket.sendExitSuccess(request.id, null);
                }),
              );
            },
          ),
          Story.Client.registerBearer(origin),
          Story.Client.awaitConnected(origin),
          Story.do("run quick merge with and without caller expectedHeadSha", (state) =>
            Effect.gen(function* () {
              const { atoms } = yield* makePullRequestAtoms(state);
              const registry = yield* makeScopedRegistry();
              const input = {
                projectId: ProjectId.make("project-1"),
                repository: "acme/web",
                number: 1,
                action: "merge" as const,
                resolveMergeMethod: () => "squash" as const,
              };
              for (const shown of [{}, { expectedHeadSha: "shown-head" }]) {
                yield* atoms.runAction.run(registry, {
                  environmentId: origin.environmentId,
                  input: { ...input, ...shown },
                });
              }
              expect(pinned).toEqual(["checked-head", "shown-head"]);
            }),
          ),
        );
      },
    );

    it.effect("shows an action's reply in loaded readers and moves list rows without reads", () => {
      const origin = Story.Host.define("environment-1", {
        label: "Origin",
        httpBaseUrl: "https://origin.example.test",
      });
      const reads: Array<string> = [];
      const replies: Array<unknown> = [];
      const listAnswers: Array<unknown> = [];

      const openDetail = makeDetail({ state: "open", isDraft: true, observedAt: 100 });
      const openPreview = makePreview({ state: "open", isDraft: true, observedAt: 100 });
      const openSummary = makeSummary({ state: "open", isDraft: true, observedAt: 100 });
      const openRow = makeListEntry({ state: "open", isDraft: true, observedAt: 100 });

      const story = Story.make({
        name: "pr-action-reply-patches-readers-and-lists",
        hosts: [origin],
      });

      return story(
        Story.Host.configure(origin, "install PR read and action handlers", (host) => {
          installSilentRefreshStream(host);
          host.setRpcHandler(WS_METHODS.pullRequestsDetail, ({ socket, request }) =>
            Effect.sync(() => {
              reads.push("detail");
              socket.sendExitSuccess(request.id, encodeDetail(openDetail));
            }),
          );
          host.setRpcHandler(WS_METHODS.pullRequestsPreview, ({ socket, request }) =>
            Effect.sync(() => {
              reads.push("preview");
              socket.sendExitSuccess(request.id, encodePreview(openPreview));
            }),
          );
          host.setRpcHandler(WS_METHODS.pullRequestsSummary, ({ socket, request }) =>
            Effect.sync(() => {
              reads.push("summary");
              socket.sendExitSuccess(request.id, encodeSummary(openSummary));
            }),
          );
          host.setRpcHandler(WS_METHODS.pullRequestsList, ({ socket, request }) =>
            Effect.sync(() => {
              const payload = request.payload as PullRequestListInput;
              reads.push(`list:${payload.state}`);
              socket.sendExitSuccess(
                request.id,
                encodeListResult(makeListResult(payload.state === "merged" ? [] : [openRow])),
              );
            }),
          );
          host.setRpcHandler(WS_METHODS.pullRequestsRunAction, ({ socket, request }) =>
            Effect.sync(() => {
              socket.sendExitSuccess(request.id, encodeSummary(ACTION_REPLY));
            }),
          );
        }),
        Story.Client.registerBearer(origin),
        Story.Client.awaitConnected(origin),
        Story.do("mount readers, merge PR, and verify patching + persistence", (state) =>
          Effect.gen(function* () {
            const { atomRuntime, atoms } = yield* makePullRequestAtoms(state, {
              actionReply: (target, reply) =>
                Effect.sync(() => void replies.push({ target, reply })),
              list: (_target, value) => Effect.sync(() => void listAnswers.push(value.entries)),
            });
            const registry = yield* makeScopedRegistry();
            const target = { environmentId: origin.environmentId, input: ACTION_REFERENCE };
            const list = (input: PullRequestListInput) =>
              atoms.list({ environmentId: target.environmentId, input });

            const readers: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<object, unknown>>> = [
              atoms.detail(target),
              atoms.preview(target),
              createLinkedPullRequestSummaryAtomFamily(atomRuntime, atoms.refreshes)(target),
            ];
            const all = list({ state: "all" });
            const openDrafts = list({ state: "open", filters: { draft: "only" } });
            const merged = list({ state: "merged" });
            const literal = list({ state: "all", query: "is:draft" });
            for (const atom of [...readers, all, openDrafts, merged, literal]) {
              registry.mount(atom);
              yield* Effect.promise(() => executeAtomQuery(registry, atom));
            }
            reads.length = 0;

            const answer = yield* Effect.exit(
              atoms.runAction.run(registry, {
                ...target,
                input: { ...target.input, action: "merge" },
              }),
            );

            expect(answer).toMatchObject({ _tag: "Success", value: ACTION_REPLY });
            for (const atom of readers) {
              expect(Option.getOrThrow(AsyncResult.value(registry.get(atom)))).toMatchObject({
                state: "merged",
                isDraft: false,
                title: "Ship it",
              });
            }
            expect(Option.getOrThrow(AsyncResult.value(registry.get(all))).entries).toMatchObject([
              { state: "merged", isDraft: false, observedAt: 100 },
            ]);
            expect(Option.getOrThrow(AsyncResult.value(registry.get(openDrafts))).entries).toEqual(
              [],
            );
            expect(
              Option.getOrThrow(AsyncResult.value(registry.get(literal))).entries,
            ).toMatchObject([{ state: "merged", isDraft: false }]);
            expect(replies).toEqual([{ target, reply: ACTION_REPLY }]);

            const summaryKey = queryPersistenceKey(
              "environment-data:pull-requests:linked-summary",
              ACTION_REFERENCE,
            );
            const savedSummary = state.storage.queryCache.get(
              `${origin.environmentId}::${summaryKey}`,
            );
            expect(decodeJsonUnknown(savedSummary ?? "null")).toMatchObject({ state: "merged" });
            expect(listAnswers).toContainEqual([expect.objectContaining({ state: "merged" })]);

            yield* AtomRegistry.getResult(registry, merged, { suspendOnWaiting: true });
            expect(reads).toEqual(["list:merged"]);
          }),
        ),
      );
    });

    it.effect(
      "shows a detail read's merge verdict in loaded list rows of the same branches",
      () => {
        const origin = Story.Host.define("environment-1", {
          label: "Origin",
          httpBaseUrl: "https://origin.example.test",
        });
        let detail: PullRequestDetail = makeDetail({
          mergeability: "conflicting",
          observedAt: 300,
        });

        const story = Story.make({
          name: "pr-detail-mergeability-propagates-to-list",
          hosts: [origin],
        });

        return story(
          Story.Host.configure(origin, "install detail and list handlers", (host) => {
            installSilentRefreshStream(host);
            host.setRpcHandler(WS_METHODS.pullRequestsDetail, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitSuccess(request.id, encodeDetail(detail));
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsList, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitSuccess(
                  request.id,
                  encodeListResult(makeListResult([makeListEntry({ observedAt: 100 })])),
                );
              }),
            );
          }),
          Story.Client.registerBearer(origin),
          Story.Client.awaitConnected(origin),
          Story.do("load list and detail, then retarget base branch", (state) =>
            Effect.gen(function* () {
              const { atoms } = yield* makePullRequestAtoms(state);
              const registry = yield* makeScopedRegistry();
              const list = atoms.list({
                environmentId: origin.environmentId,
                input: { state: "open" },
              });
              const detailAtom = atoms.detail({
                environmentId: origin.environmentId,
                input: ACTION_REFERENCE,
              });
              registry.mount(list);
              registry.mount(detailAtom);
              yield* Effect.promise(() => executeAtomQuery(registry, list));
              const mergeability = () =>
                Option.getOrThrow(AsyncResult.value(registry.get(list))).entries[0]?.mergeability;

              yield* Effect.promise(() => executeAtomQuery(registry, detailAtom));
              expect(mergeability()).toBe("conflicting");

              detail = {
                ...detail,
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
        );
      },
    );

    it.effect(
      "keeps an action's reply when a refresh started before the action answers late",
      () => {
        const origin = Story.Host.define("environment-1", {
          label: "Origin",
          httpBaseUrl: "https://origin.example.test",
        });
        let prState: "open" | "merged" = "open";
        let reads = 0;
        const started = Deferred.makeUnsafe<void>();
        const release = Deferred.makeUnsafe<void>();
        const settled = Deferred.makeUnsafe<void>();

        const story = Story.make({
          name: "pr-late-pre-mutation-refresh-cannot-overwrite-reply",
          hosts: [origin],
        });

        return story(
          Story.Host.configure(origin, "install slow detail refresh and merge handlers", (host) => {
            installSilentRefreshStream(host);
            host.setRpcHandler(WS_METHODS.pullRequestsDetail, ({ socket, request }) =>
              Effect.gen(function* () {
                reads += 1;
                const snapshot = makeDetail({ state: prState, isDraft: false, observedAt: 100 });
                if (reads === 2) {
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
            host.setRpcHandler(WS_METHODS.pullRequestsRunAction, ({ socket, request }) =>
              Effect.sync(() => {
                prState = "merged";
                socket.sendExitSuccess(request.id, encodeSummary(ACTION_REPLY));
              }),
            );
          }),
          Story.Client.registerBearer(origin),
          Story.Client.awaitConnected(origin),
          Story.do("start refresh, run merge, release late refresh, verify merged state", (state) =>
            Effect.gen(function* () {
              const { atoms } = yield* makePullRequestAtoms(state);
              const registry = yield* makeScopedRegistry();
              const target = { environmentId: origin.environmentId, input: ACTION_REFERENCE };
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
                (yield* AtomRegistry.getResult(registry, detail, { suspendOnWaiting: true })).state,
              ).toBe("merged");
              expect(Option.getOrThrow(AsyncResult.value(registry.get(detail))).state).toBe(
                "merged",
              );
            }),
          ),
        );
      },
    );

    it.effect.each([
      ["close", { state: "closed" }, "open"],
      ["reopen", { state: "open" }, "closed"],
      ["ready", { isDraft: false }, "open"],
      ["draft", { isDraft: true }, "open"],
      ["enable-auto-merge", { autoMergeEnabled: true }, "open"],
      ["disable-auto-merge", { autoMergeEnabled: false }, "open"],
    ] as const)("shows %s in loaded readers before the host replies", ([action, shown, from]) => {
      const origin = Story.Host.define("environment-1", {
        label: "Origin",
        httpBaseUrl: "https://origin.example.test",
      });
      let reads = 0;
      const sent = Deferred.makeUnsafe<void>();
      const release = Deferred.makeUnsafe<void>();
      const autoMergeFields =
        action === "disable-auto-merge"
          ? {
              mergeQueue: { position: 1, state: "queued" as const },
              autoMergeMethod: "squash" as const,
            }
          : {};
      const beforeSummary = makeSummary({
        state: from,
        isDraft: action === "ready",
        autoMergeEnabled: action === "disable-auto-merge",
        ...autoMergeFields,
      });
      const beforeDetail = makeDetail({
        state: from,
        isDraft: action === "ready",
        autoMergeEnabled: action === "disable-auto-merge",
        ...autoMergeFields,
      });
      const beforePreview = makePreview({
        state: from,
        isDraft: action === "ready",
      });
      const beforeRow = makeListEntry({
        state: from,
        isDraft: action === "ready",
      });

      let currentDetail = beforeDetail;

      const story = Story.make({
        name: `pr-optimistic-action-${action}`,
        hosts: [origin],
      });

      return story(
        Story.Host.configure(origin, "install optimistic action handlers", (host) => {
          installSilentRefreshStream(host);
          host.setRpcHandler(WS_METHODS.pullRequestsDetail, ({ socket, request }) =>
            Effect.sync(() => {
              reads += 1;
              socket.sendExitSuccess(request.id, encodeDetail(currentDetail));
            }),
          );
          host.setRpcHandler(WS_METHODS.pullRequestsPreview, ({ socket, request }) =>
            Effect.sync(() => {
              reads += 1;
              socket.sendExitSuccess(request.id, encodePreview(beforePreview));
            }),
          );
          host.setRpcHandler(WS_METHODS.pullRequestsSummary, ({ socket, request }) =>
            Effect.sync(() => {
              reads += 1;
              socket.sendExitSuccess(request.id, encodeSummary(beforeSummary));
            }),
          );
          host.setRpcHandler(WS_METHODS.pullRequestsList, ({ socket, request }) =>
            Effect.sync(() => {
              reads += 1;
              socket.sendExitSuccess(request.id, encodeListResult(makeListResult([beforeRow])));
            }),
          );
          host.setRpcHandler(WS_METHODS.pullRequestsRunAction, ({ socket, request }) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(sent, undefined);
              yield* Deferred.await(release);
              currentDetail = {
                ...beforeDetail,
                ...shown,
                updatedAt: "2026-10-27T10:00:00Z",
                observedAt: 200,
              };
              socket.sendExitSuccess(
                request.id,
                encodeSummary({
                  ...beforeSummary,
                  ...shown,
                  updatedAt: "2026-10-27T10:00:00Z",
                  observedAt: 200,
                }),
              );
            }),
          );
        }),
        Story.Client.registerBearer(origin),
        Story.Client.awaitConnected(origin),
        Story.do("observe optimistic state before host reply and post-reply settlement", (state) =>
          Effect.gen(function* () {
            const { atomRuntime, atoms } = yield* makePullRequestAtoms(state);
            const registry = yield* makeScopedRegistry();
            const target = { environmentId: origin.environmentId, input: ACTION_REFERENCE };
            const readers: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<object, unknown>>> = [
              atoms.detail(target),
              atoms.preview(target),
              createLinkedPullRequestSummaryAtomFamily(atomRuntime, atoms.refreshes)(target),
            ];
            const list = atoms.list({
              environmentId: target.environmentId,
              input: { state: from },
            });
            for (const atom of [...readers, list]) {
              registry.mount(atom);
              yield* Effect.promise(() => executeAtomQuery(registry, atom));
            }
            reads = 0;

            const acting = yield* Effect.exit(
              atoms.runAction.run(registry, { ...target, input: { ...ACTION_REFERENCE, action } }),
            ).pipe(Effect.forkScoped);
            yield* Deferred.await(sent);

            for (const atom of readers.slice(
              0,
              action.includes("auto-merge") ? 1 : readers.length,
            )) {
              expect(Option.getOrThrow(AsyncResult.value(registry.get(atom)))).toMatchObject(shown);
            }
            const rows = Option.getOrThrow(AsyncResult.value(registry.get(list))).entries;
            if ("state" in shown) expect(rows).toEqual([]);
            else if ("isDraft" in shown) expect(rows).toMatchObject([shown]);
            else expect(rows).toHaveLength(1);

            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(acting);

            if (action === "reopen") {
              yield* awaitAtomSettled(registry, readers[0]!);
            } else {
              for (let i = 0; i < 4; i += 1) yield* Effect.yieldNow;
            }

            expect(Option.getOrThrow(AsyncResult.value(registry.get(readers[0]!)))).toMatchObject({
              ...shown,
              updatedAt: "2026-10-27T10:00:00Z",
            });
            if (action === "disable-auto-merge") {
              const summary = Option.getOrThrow(AsyncResult.value(registry.get(readers[2]!)));
              expect(summary).not.toHaveProperty("mergeQueue");
              expect(summary).not.toHaveProperty("autoMergeMethod");
            }
            expect(reads).toBe(action === "reopen" ? 1 : 0);
          }),
        ),
      );
    });

    it.effect(
      "puts readers back when the host refuses an action, and saves nothing it guessed",
      () => {
        const origin = Story.Host.define("environment-1", {
          label: "Origin",
          httpBaseUrl: "https://origin.example.test",
        });
        const sent = Deferred.makeUnsafe<void>();
        const release = Deferred.makeUnsafe<void>();

        const story = Story.make({
          name: "pr-rollback-on-refused-close",
          hosts: [origin],
        });

        return story(
          Story.Host.configure(
            origin,
            "install detail, list, and refusing close handlers",
            (host) => {
              installSilentRefreshStream(host);
              host.setRpcHandler(WS_METHODS.pullRequestsDetail, ({ socket, request }) =>
                Effect.sync(() => {
                  socket.sendExitSuccess(
                    request.id,
                    encodeDetail(makeDetail({ state: "open", isDraft: false, observedAt: 100 })),
                  );
                }),
              );
              host.setRpcHandler(WS_METHODS.pullRequestsList, ({ socket, request }) =>
                Effect.sync(() => {
                  socket.sendExitSuccess(
                    request.id,
                    encodeListResult(
                      makeListResult([
                        makeListEntry({ state: "open", isDraft: false, observedAt: 100 }),
                      ]),
                    ),
                  );
                }),
              );
              host.setRpcHandler(WS_METHODS.pullRequestsRunAction, ({ socket, request }) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(sent, undefined);
                  yield* Deferred.await(release);
                  socket.sendExitFail(
                    request.id,
                    encodePrError(
                      new PullRequestOperationError({
                        operation: "runAction",
                        detail: "You cannot close this pull request.",
                      }),
                    ),
                  );
                }),
              );
            },
          ),
          Story.Client.registerBearer(origin),
          Story.Client.awaitConnected(origin),
          Story.do("close PR, observe optimistic state, refuse, and verify rollback", (state) =>
            Effect.gen(function* () {
              const { atoms } = yield* makePullRequestAtoms(state);
              const registry = yield* makeScopedRegistry();
              const target = { environmentId: origin.environmentId, input: ACTION_REFERENCE };
              const detail = atoms.detail(target);
              const list = atoms.list({
                environmentId: target.environmentId,
                input: { state: "open" },
              });
              const loaded: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<object, unknown>>> = [
                detail,
                list,
              ];
              for (const atom of loaded) {
                registry.mount(atom);
                yield* Effect.promise(() => executeAtomQuery(registry, atom));
              }

              const acting = yield* Effect.exit(
                atoms.runAction.run(registry, {
                  ...target,
                  input: { ...ACTION_REFERENCE, action: "close" },
                }),
              ).pipe(Effect.forkScoped);
              yield* Deferred.await(sent);
              expect(Option.getOrThrow(AsyncResult.value(registry.get(detail))).state).toBe(
                "closed",
              );
              const held = Option.getOrThrow(
                AsyncResult.value(registry.get(pullRequestHostAnswer(list))),
              ).entries;
              const shownHeld = () =>
                editHeldPullRequestListEntries({ state: "open" }, held, () =>
                  registry.get(pullRequestPendingEditsFor(target.environmentId, ACTION_REFERENCE)),
                );
              expect(shownHeld()).toEqual([]);

              yield* Deferred.succeed(release, undefined);
              expect((yield* Fiber.join(acting))._tag).toBe("Failure");

              expect(Option.getOrThrow(AsyncResult.value(registry.get(detail))).state).toBe("open");
              expect(
                Option.getOrThrow(AsyncResult.value(registry.get(list))).entries,
              ).toMatchObject([{ state: "open" }]);
              expect(shownHeld()).toMatchObject([{ state: "open" }]);
              expect(
                [...state.storage.queryCache.values()].some((payload) =>
                  payload.includes('"closed"'),
                ),
              ).toBe(false);
            }),
          ),
        );
      },
    );

    it.effect.each(["accepted", "refused"] as const)(
      "shows a title edit at once and keeps it only when the host takes it (%s)",
      (outcome) => {
        const origin = Story.Host.define("environment-1", {
          label: "Origin",
          httpBaseUrl: "https://origin.example.test",
        });
        let title = "Original";
        let reads = 0;
        const sent = Deferred.makeUnsafe<void>();
        const release = Deferred.makeUnsafe<void>();

        const story = Story.make({
          name: `pr-title-edit-${outcome}`,
          hosts: [origin],
        });

        return story(
          Story.Host.configure(
            origin,
            "install detail, preview, list, and update handlers",
            (host) => {
              installSilentRefreshStream(host);
              host.setRpcHandler(WS_METHODS.pullRequestsDetail, ({ socket, request }) =>
                Effect.sync(() => {
                  reads += 1;
                  socket.sendExitSuccess(
                    request.id,
                    encodeDetail(makeDetail({ state: "open", title, observedAt: reads })),
                  );
                }),
              );
              host.setRpcHandler(WS_METHODS.pullRequestsPreview, ({ socket, request }) =>
                Effect.sync(() => {
                  reads += 1;
                  socket.sendExitSuccess(
                    request.id,
                    encodePreview(makePreview({ state: "open", title, observedAt: reads })),
                  );
                }),
              );
              host.setRpcHandler(WS_METHODS.pullRequestsList, ({ socket, request }) =>
                Effect.sync(() => {
                  reads += 1;
                  socket.sendExitSuccess(
                    request.id,
                    encodeListResult(
                      makeListResult([
                        makeListEntry({
                          state: "open",
                          title,
                          updatedAt: ACTION_REPLY.updatedAt,
                        }),
                      ]),
                    ),
                  );
                }),
              );
              host.setRpcHandler(WS_METHODS.pullRequestsUpdate, ({ socket, request }) =>
                Effect.gen(function* () {
                  const payload = request.payload as { readonly title?: string };
                  yield* Deferred.succeed(sent, undefined);
                  yield* Deferred.await(release);
                  if (outcome === "refused") {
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
                  title = payload.title ?? title;
                  socket.sendExitSuccess(request.id, null);
                }),
              );
            },
          ),
          Story.Client.registerBearer(origin),
          Story.Client.awaitConnected(origin),
          Story.do("edit PR title and verify optimistic + settled states", (state) =>
            Effect.gen(function* () {
              let held: ReadonlyArray<PullRequestListEntry> = [];
              let observedTitle = "Original";
              const { atoms } = yield* makePullRequestAtoms(state, {
                detail: (_target, d) =>
                  Effect.sync(() => {
                    observedTitle = d.title;
                  }),
                acceptedEdit: (_target, edit) =>
                  Effect.sync(() => {
                    observedTitle = edit.title ?? observedTitle;
                    held = editHeldPullRequestListEntries({ state: "open" }, held, () => [edit]);
                  }),
              });
              const registry = yield* makeScopedRegistry();
              const target = { environmentId: origin.environmentId, input: ACTION_REFERENCE };
              const detail = atoms.detail(target);
              const preview = atoms.preview(target);
              const list = atoms.list({
                environmentId: target.environmentId,
                input: { state: "open" },
              });
              const loaded: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<object, unknown>>> = [
                detail,
                preview,
                list,
              ];
              for (const atom of loaded) {
                registry.mount(atom);
                yield* Effect.promise(() => executeAtomQuery(registry, atom));
              }
              held = Option.getOrThrow(
                AsyncResult.value(registry.get(pullRequestHostAnswer(list))),
              ).entries;
              const retained = heldPullRequestListEntriesAtom(
                target.environmentId,
                { state: "open" },
                held,
              );
              registry.mount(retained);
              const titles = () => [
                Option.getOrThrow(AsyncResult.value(registry.get(detail))).title,
                Option.getOrThrow(AsyncResult.value(registry.get(preview))).title,
                Option.getOrThrow(AsyncResult.value(registry.get(list))).entries[0]?.title,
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

              expect(titles()).toEqual(
                outcome === "refused"
                  ? ["Original", "Original", "Original", "Original"]
                  : ["Edited", "Edited", "Edited", "Edited"],
              );
              expect(observedTitle).toBe(outcome === "refused" ? "Original" : "Edited");
              expect(held[0]?.title).toBe(outcome === "refused" ? "Original" : "Edited");
              expect(Option.getOrThrow(AsyncResult.value(registry.get(retained)))[0]?.title).toBe(
                outcome === "refused" ? "Original" : "Edited",
              );
              expect(reads).toBe(3);
            }),
          ),
        );
      },
    );

    it.effect.each(["accepted", "refused"] as const)(
      "keeps a label change on retained rows only when the host takes it (%s)",
      (outcome) => {
        const origin = Story.Host.define("environment-1", {
          label: "Origin",
          httpBaseUrl: "https://origin.example.test",
        });
        const sent = Deferred.makeUnsafe<void>();
        const release = Deferred.makeUnsafe<void>();
        const existing = { name: "existing", color: "111111" };
        const added = { name: "new", color: "abcdef" };

        const story = Story.make({
          name: `pr-set-labels-${outcome}`,
          hosts: [origin],
        });

        return story(
          Story.Host.configure(
            origin,
            "install detail, labelCandidates, and setLabels handlers",
            (host) => {
              installSilentRefreshStream(host);
              host.setRpcHandler(WS_METHODS.pullRequestsDetail, ({ socket, request }) =>
                Effect.sync(() => {
                  socket.sendExitSuccess(
                    request.id,
                    encodeDetail(makeDetail({ state: "open", labels: [existing] })),
                  );
                }),
              );
              host.setRpcHandler(WS_METHODS.pullRequestsLabelCandidates, ({ socket, request }) =>
                Effect.sync(() => {
                  socket.sendExitSuccess(
                    request.id,
                    encodeLabelCandidates({
                      candidates: [
                        { ...existing, description: null, isApplied: true },
                        { ...added, description: null, isApplied: false },
                      ],
                      truncated: false,
                    }),
                  );
                }),
              );
              host.setRpcHandler(WS_METHODS.pullRequestsSetLabels, ({ socket, request }) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(sent, undefined);
                  yield* Deferred.await(release);
                  if (outcome === "refused") {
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
            },
          ),
          Story.Client.registerBearer(origin),
          Story.Client.awaitConnected(origin),
          Story.do("apply label and verify optimistic + settled states", (state) =>
            Effect.gen(function* () {
              let held: ReadonlyArray<PullRequestListEntry> = [
                makeListEntry({ labels: [existing] }),
              ];
              const { atoms } = yield* makePullRequestAtoms(state, {
                acceptedEdit: (_target, edit) =>
                  Effect.sync(() => {
                    held = editHeldPullRequestListEntries({ state: "open" }, held, () => [edit]);
                  }),
              });
              const registry = yield* makeScopedRegistry();
              const target = { environmentId: origin.environmentId, input: ACTION_REFERENCE };
              const retained = heldPullRequestListEntriesAtom(
                target.environmentId,
                { state: "open" },
                held,
              );
              registry.mount(retained);
              const detail = atoms.detail(target);
              const candidates = atoms.labelCandidates(target);
              const loaded: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<object, unknown>>> = [
                detail,
                candidates,
              ];
              for (const atom of loaded) {
                registry.mount(atom);
                yield* Effect.promise(() => executeAtomQuery(registry, atom));
              }

              const labelling = yield* Effect.exit(
                atoms.setLabels.run(registry, {
                  ...target,
                  input: { ...ACTION_REFERENCE, labels: ["new"], applied: true },
                }),
              ).pipe(Effect.forkScoped);
              yield* Deferred.await(sent);
              expect(Option.getOrThrow(AsyncResult.value(registry.get(detail))).labels).toEqual([
                existing,
                added,
              ]);
              expect(
                Option.getOrThrow(AsyncResult.value(registry.get(candidates))).candidates.map(
                  (candidate) => candidate.isApplied,
                ),
              ).toEqual([true, true]);

              yield* Deferred.succeed(release, undefined);
              expect((yield* Fiber.join(labelling))._tag).toBe(
                outcome === "refused" ? "Failure" : "Success",
              );
              if (outcome === "refused") {
                yield* awaitAtomSettled(registry, candidates);
              }

              expect(held[0]?.labels).toEqual(
                outcome === "refused" ? [existing] : [existing, added],
              );
              expect(
                Option.getOrThrow(AsyncResult.value(registry.get(retained)))[0]?.labels,
              ).toEqual(outcome === "refused" ? [existing] : [existing, added]);
              expect(Option.getOrThrow(AsyncResult.value(registry.get(detail))).labels).toEqual(
                outcome === "refused" ? [existing] : [existing, added],
              );
              expect(
                Option.getOrThrow(AsyncResult.value(registry.get(candidates))).candidates.map(
                  (candidate) => candidate.isApplied,
                ),
              ).toEqual(outcome === "refused" ? [true, false] : [true, true]);
            }),
          ),
        );
      },
    );

    it.effect("shows a close in the checks read the panel takes its state from", () => {
      const origin = Story.Host.define("environment-1", {
        label: "Origin",
        httpBaseUrl: "https://origin.example.test",
      });
      const sent = Deferred.makeUnsafe<void>();
      const release = Deferred.makeUnsafe<void>();
      let reads = 0;

      const story = Story.make({
        name: "pr-checks-shows-close-while-reread-pending",
        hosts: [origin],
      });

      return story(
        Story.Host.configure(origin, "install checks and close action handlers", (host) => {
          installSilentRefreshStream(host);
          host.setRpcHandler(WS_METHODS.pullRequestsChecks, ({ socket, request, interrupted }) => {
            if (reads++ === 0) {
              return Effect.sync(() => {
                socket.sendExitSuccess(
                  request.id,
                  encodeChecks({ state: "open", checks: [], observedAt: 100 }),
                );
              });
            }
            return Deferred.await(interrupted).pipe(Effect.ensuring(Effect.void));
          });
          host.setRpcHandler(WS_METHODS.pullRequestsRunAction, ({ socket, request }) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(sent, undefined);
              yield* Deferred.await(release);
              socket.sendExitSuccess(
                request.id,
                encodeSummary({ ...ACTION_REPLY, state: "closed" }),
              );
            }),
          );
        }),
        Story.Client.registerBearer(origin),
        Story.Client.awaitConnected(origin),
        Story.do("close PR and confirm checks panel keeps closed state", (state) =>
          Effect.gen(function* () {
            const { atoms } = yield* makePullRequestAtoms(state);
            const registry = yield* makeScopedRegistry();
            const target = { environmentId: origin.environmentId, input: ACTION_REFERENCE };
            const checks = atoms.checks(target);
            registry.mount(checks);
            yield* Effect.promise(() => executeAtomQuery(registry, checks));
            const checksState = () =>
              Option.getOrThrow(AsyncResult.value(registry.get(checks)))?.state;

            const acting = yield* Effect.exit(
              atoms.runAction.run(registry, {
                ...target,
                input: { ...ACTION_REFERENCE, action: "close" },
              }),
            ).pipe(Effect.forkScoped);
            yield* Deferred.await(sent);
            expect(checksState()).toBe("closed");

            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(acting);
            expect(checksState()).toBe("closed");
          }),
        ),
      );
    });
  });

  describe("cold-start stack persistence and open-detail host-edit refresh", () => {
    it.effect("paints a saved stack answer at once while the host read is out", () => {
      const origin = Story.Host.define("environment-1", {
        label: "Origin",
        httpBaseUrl: "https://origin.example.test",
      });
      const sent = Deferred.makeUnsafe<void>();
      let blockReads = false;

      const story = Story.make({
        name: "pr-cold-start-saved-stack-paints-immediately",
        hosts: [origin],
      });

      return story(
        Story.Host.configure(origin, "install stack handler", (host) => {
          installSilentRefreshStream(host);
          host.setRpcHandler(WS_METHODS.pullRequestsStack, ({ socket, request, interrupted }) => {
            if (!blockReads) {
              return Effect.sync(() => {
                socket.sendExitSuccess(request.id, encodeStack(null));
              });
            }
            return Deferred.succeed(sent, undefined).pipe(
              Effect.andThen(Deferred.await(interrupted)),
              Effect.ensuring(Effect.void),
            );
          });
        }),
        Story.Client.registerBearer(origin),
        Story.Client.awaitConnected(origin),
        Story.do("populate persisted null stack answer", (state) =>
          Effect.gen(function* () {
            const { atomRuntime } = yield* makePullRequestAtoms(state);
            const registry = yield* makeScopedRegistry();
            const target = { environmentId: origin.environmentId, input: ACTION_REFERENCE };
            const stacks = createPullRequestStackAtomFamily(atomRuntime);
            const first = stacks(target);
            registry.mount(first);
            yield* Effect.promise(() => executeAtomQuery(registry, first));
            expect(registry.get(stacks.answered(target))).toBe(true);
            blockReads = true;
          }),
        ),
        Story.Client.restart(),
        Story.Client.awaitConnected(origin),
        Story.do("mount stack on restarted runtime while host read stays pending", (state) =>
          Effect.gen(function* () {
            const { atomRuntime } = yield* makePullRequestAtoms(state);
            const registry = yield* makeScopedRegistry();
            const target = { environmentId: origin.environmentId, input: ACTION_REFERENCE };
            const waitingStacks = createPullRequestStackAtomFamily(atomRuntime);
            const stack = waitingStacks(target);
            registry.mount(stack);
            yield* Deferred.await(sent);
            expect(registry.get(stack)).toMatchObject({ _tag: "Success", value: null });
            expect(registry.get(waitingStacks.answered(target))).toBe(false);
          }),
        ),
      );
    });

    it.effect("shows an open detail a description edited on the host, of a merged PR too", () => {
      const origin = Story.Host.define("environment-1", {
        label: "Origin",
        httpBaseUrl: "https://origin.example.test",
      });
      let body = "Old description";
      let reads = 0;

      const story = Story.make({
        name: "pr-open-detail-refreshes-after-60s-for-merged-pr",
        hosts: [origin],
      });

      return story(
        Story.Host.configure(origin, "install merged detail handler", (host) => {
          installSilentRefreshStream(host);
          host.setRpcHandler(WS_METHODS.pullRequestsDetail, ({ socket, request }) =>
            Effect.sync(() => {
              reads += 1;
              socket.sendExitSuccess(
                request.id,
                encodeDetail(makeDetail({ body, state: "merged" })),
              );
            }),
          );
        }),
        Story.Client.registerBearer(origin),
        Story.Client.awaitConnected(origin),
        Story.do("advance refresh interval timers past 60s on mounted merged detail", (state) =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* Effect.acquireRelease(
                Effect.sync(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })),
                () => Effect.sync(() => vi.useRealTimers()),
              );

              const { atoms } = yield* makePullRequestAtoms(state);
              const registry = yield* makeScopedRegistry();
              const detail = atoms.detail({
                environmentId: origin.environmentId,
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
              expect(reads).toBe(1);

              vi.advanceTimersByTime(5_000);
              yield* changed.await;
              expect(reads).toBe(2);
            }),
          ),
        ),
      );
    });
  });

  describe("shared refresh streams, multi-client sync, scoped filtering, and linked-thread refreshes", () => {
    it.effect(
      "shares one refresh stream between independently created pull request readers",
      () => {
        const origin = Story.Host.define("environment-1", {
          label: "Origin",
          httpBaseUrl: "https://origin.example.test",
        });
        let title = "Original title";
        let hub!: RefreshStreamHub;

        const story = Story.make({
          name: "pr-shared-refresh-stream-across-independent-readers",
          hosts: [origin],
        });

        return story(
          Story.Host.configure(origin, "install shared refresh stream and readers", (host) => {
            hub = installRefreshStreamHub(host);
            host.setRpcHandler(WS_METHODS.pullRequestsSummary, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitSuccess(
                  request.id,
                  encodeSummary(makeSummary({ title, state: "open" })),
                );
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsDetail, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitSuccess(
                  request.id,
                  encodeDetail(makeDetail({ title, state: "open" })),
                );
              }),
            );
          }),
          Story.Client.registerBearer(origin),
          Story.Client.awaitConnected(origin),
          Story.do(
            "mount summary and detail readers, push refresh, verify single subscription",
            (state) =>
              Effect.gen(function* () {
                const { atomRuntime, atoms } = yield* makePullRequestAtoms(state);
                const registry = yield* makeScopedRegistry();
                const target = {
                  environmentId: origin.environmentId,
                  input: {
                    projectId: ProjectId.make("project-1"),
                    repository: "acme/web",
                    number: 1,
                  },
                };
                const summary = createLinkedPullRequestSummaryAtomFamily(atomRuntime)(target);
                const detail = atoms.detail(target);
                for (const atom of [summary, detail]) {
                  const unmount = registry.mount(atom);
                  yield* Effect.addFinalizer(() => Effect.sync(unmount));
                  expect((yield* AtomRegistry.getResult(registry, atom)).title).toBe(title);
                }
                yield* Deferred.await(hub.subscribed);
                hub.push(0);
                yield* AtomRegistry.getResult(
                  registry,
                  atoms.refreshes({ environmentId: target.environmentId, input: {} }),
                );
                expect(hub.subscriptionCount()).toBe(1);

                const changed = [summary, detail].map((atom) => {
                  const ready = Latch.makeUnsafe();
                  const stop = registry.subscribe(atom, (result) => {
                    if (AsyncResult.isSuccess(result) && result.value.title === "Updated title") {
                      ready.openUnsafe();
                    }
                  });
                  return { ready, stop };
                });
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => changed.forEach(({ stop }) => stop())),
                );
                title = "Updated title";
                hub.push(1);
                for (const { ready } of changed) yield* ready.await;
                expect(hub.subscriptionCount()).toBe(1);
              }),
          ),
        );
      },
    );

    it.effect(
      "shares close, reopen, and merge with an untouched client's mounted PR readers",
      () => {
        const origin = Story.Host.define("environment-1", {
          label: "Origin",
          httpBaseUrl: "https://origin.example.test",
        });
        let prState: "open" | "closed" | "merged" = "open";
        let revision = 0;
        let hub!: RefreshStreamHub;

        const story = Story.make({
          name: "pr-multi-client-close-reopen-merge-refresh",
          hosts: [origin],
        });

        return story(
          Story.Host.configure(origin, "install multi-client PR handlers", (host) => {
            hub = installRefreshStreamHub(host);
            host.setRpcHandler(WS_METHODS.pullRequestsSummary, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitSuccess(request.id, encodeSummary(makeSummary({ state: prState })));
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsDetail, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitSuccess(request.id, encodeDetail(makeDetail({ state: prState })));
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsList, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitSuccess(
                  request.id,
                  encodeListResult(makeListResult([makeListEntry({ number: 1, state: prState })])),
                );
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsRunAction, ({ socket, request }) =>
              Effect.sync(() => {
                const action = (request.payload as PullRequestActionInput).action;
                prState = action === "close" ? "closed" : action === "merge" ? "merged" : "open";
                revision += 1;
                hub.push(revision);
                socket.sendExitSuccess(request.id, null);
              }),
            );
          }),
          Story.Client.registerBearer(origin),
          Story.Client.awaitConnected(origin),
          Story.do(
            "run mutations on writer client and verify untouched reader client updates",
            (state) =>
              Effect.gen(function* () {
                const writer = yield* makePullRequestAtoms(state);
                const writerRegistry = yield* makeScopedRegistry();
                const reader = yield* makePullRequestAtoms(state);
                const readerRegistry = yield* makeScopedRegistry();

                const target = {
                  environmentId: origin.environmentId,
                  input: ACTION_REFERENCE,
                };
                const detail = reader.atoms.detail(target);
                const summary = createLinkedPullRequestSummaryAtomFamily(
                  reader.atomRuntime,
                  reader.atoms.refreshes,
                )(target);
                const list = reader.atoms.list({
                  environmentId: origin.environmentId,
                  input: { state: "all" },
                });
                const unmountDetail = readerRegistry.mount(detail);
                const unmountSummary = readerRegistry.mount(summary);
                const unmountList = readerRegistry.mount(list);
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    unmountDetail();
                    unmountSummary();
                    unmountList();
                  }),
                );
                expect((yield* AtomRegistry.getResult(readerRegistry, detail)).state).toBe("open");
                expect((yield* AtomRegistry.getResult(readerRegistry, summary)).state).toBe("open");
                expect(
                  (yield* AtomRegistry.getResult(readerRegistry, list)).entries[0]?.state,
                ).toBe("open");
                yield* Deferred.await(hub.subscribed);

                for (const [action, expected] of [
                  ["close", "closed"],
                  ["reopen", "open"],
                  ["merge", "merged"],
                ] as const) {
                  const detailChanged = Latch.makeUnsafe();
                  const summaryChanged = Latch.makeUnsafe();
                  const listChanged = Latch.makeUnsafe();
                  const stops = [
                    readerRegistry.subscribe(detail, (result) => {
                      if (AsyncResult.isSuccess(result) && result.value.state === expected) {
                        detailChanged.openUnsafe();
                      }
                    }),
                    readerRegistry.subscribe(summary, (result) => {
                      if (AsyncResult.isSuccess(result) && result.value.state === expected) {
                        summaryChanged.openUnsafe();
                      }
                    }),
                    readerRegistry.subscribe(list, (result) => {
                      if (
                        AsyncResult.isSuccess(result) &&
                        result.value.entries[0]?.state === expected
                      ) {
                        listChanged.openUnsafe();
                      }
                    }),
                  ];
                  yield* Effect.addFinalizer(() =>
                    Effect.sync(() => stops.forEach((stop) => stop())),
                  );

                  const result = yield* Effect.exit(
                    writer.atoms.runAction.run(writerRegistry, {
                      ...target,
                      input: { ...target.input, action },
                    }),
                  );
                  expect(Exit.isSuccess(result)).toBe(true);
                  yield* detailChanged.await;
                  yield* summaryChanged.await;
                  yield* listChanged.await;
                  expect((yield* AtomRegistry.getResult(readerRegistry, detail)).state).toBe(
                    expected,
                  );
                  expect((yield* AtomRegistry.getResult(readerRegistry, summary)).state).toBe(
                    expected,
                  );
                  expect(
                    (yield* AtomRegistry.getResult(readerRegistry, list)).entries[0]?.state,
                  ).toBe(expected);
                  stops.forEach((stop) => stop());
                }
              }),
          ),
        );
      },
    );

    it.effect(
      "refetches only matching scoped PR queries while preserving legacy unscoped signals",
      () => {
        const origin = Story.Host.define("environment-1", {
          label: "Origin",
          httpBaseUrl: "https://origin.example.test",
        });
        const counts = {
          detail1: 0,
          detail2: 0,
          activity1: 0,
          listP1: 0,
          listP2: 0,
          listStats: 0,
        };
        const p1 = ProjectId.make("project-1");
        const p2 = ProjectId.make("project-2");
        const ref1 = {
          projectId: p1,
          host: "github.example.com",
          repository: "acme/web",
          number: 1,
        };
        const ref2 = {
          projectId: p1,
          host: "github.example.com",
          repository: "acme/web",
          number: 2,
        };
        let hub!: RefreshStreamHub;

        const story = Story.make({
          name: "pr-scoped-refresh-filtering",
          hosts: [origin],
        });

        return story(
          Story.Host.configure(origin, "install scoped refresh PR handlers", (host) => {
            hub = installRefreshStreamHub(host);
            host.setRpcHandler(WS_METHODS.pullRequestsDetail, ({ socket, request }) =>
              Effect.sync(() => {
                const payload = request.payload as { number: number };
                if (payload.number === 1) counts.detail1 += 1;
                else counts.detail2 += 1;
                socket.sendExitSuccess(
                  request.id,
                  encodeDetail(
                    makeDetail({ number: payload.number, state: "open", observedAt: 100 }),
                  ),
                );
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsActivity, ({ socket, request }) =>
              Effect.sync(() => {
                counts.activity1 += 1;
                socket.sendExitSuccess(request.id, encodeActivity(makeActivity()));
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsList, ({ socket, request }) =>
              Effect.sync(() => {
                const payload = request.payload as { projectId?: ProjectId };
                if (payload.projectId === p1) counts.listP1 += 1;
                else counts.listP2 += 1;
                socket.sendExitSuccess(request.id, encodeListResult(makeListResult([])));
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsListStats, ({ socket, request }) =>
              Effect.sync(() => {
                counts.listStats += 1;
                socket.sendExitSuccess(request.id, encodeListStatsResult({ stats: [] }));
              }),
            );
          }),
          Story.Client.registerBearer(origin),
          Story.Client.awaitConnected(origin),
          Story.do("publish scoped turn, pushed turn, mutation, and legacy signals", (state) =>
            Effect.gen(function* () {
              const { atoms } = yield* makePullRequestAtoms(state);
              const registry = yield* makeScopedRegistry();
              const detail1 = atoms.detail({ environmentId: origin.environmentId, input: ref1 });
              const detail2 = atoms.detail({ environmentId: origin.environmentId, input: ref2 });
              const activity1 = atoms.activity({
                environmentId: origin.environmentId,
                input: ref1,
              });
              const listP1 = atoms.list({
                environmentId: origin.environmentId,
                input: { state: "open", projectId: p1 },
              });
              const listP2 = atoms.list({
                environmentId: origin.environmentId,
                input: { state: "open", projectId: p2 },
              });
              const listStats = atoms.listStats({
                environmentId: origin.environmentId,
                input: { refs: [ref1] },
              });
              const mounted: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<object, unknown>>> = [
                detail1,
                detail2,
                activity1,
                listP1,
                listP2,
                listStats,
              ];
              for (const atom of mounted) {
                registry.mount(atom);
                yield* Effect.promise(() => executeAtomQuery(registry, atom));
              }
              yield* Deferred.await(hub.subscribed);
              const publishRefresh = makeRefreshStreamDriver(
                hub,
                registry,
                atoms.refreshes({ environmentId: origin.environmentId, input: {} }),
              );
              expect(hub.subscribedInputs).toEqual([{ scoped: true }]);
              expect(counts).toEqual({
                detail1: 1,
                detail2: 1,
                activity1: 1,
                listP1: 1,
                listP2: 1,
                listStats: 1,
              });

              yield* publishRefresh(
                { revision: 1, scope: { projectId: p1 }, reason: "turn" },
                1,
                mounted,
              );
              expect(counts).toEqual({
                detail1: 2,
                detail2: 2,
                activity1: 2,
                listP1: 1,
                listP2: 1,
                listStats: 2,
              });

              yield* publishRefresh(
                { revision: 2, scope: { projectId: p2 }, reason: "turn-pushed" },
                2,
                mounted,
              );
              expect(counts).toEqual({
                detail1: 2,
                detail2: 2,
                activity1: 2,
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
              expect(counts).toEqual({
                detail1: 3,
                detail2: 2,
                activity1: 3,
                listP1: 2,
                listP2: 2,
                listStats: 3,
              });

              yield* publishRefresh(4, 4, mounted);
              expect(counts).toEqual({
                detail1: 4,
                detail2: 3,
                activity1: 4,
                listP1: 3,
                listP2: 3,
                listStats: 4,
              });
            }),
          ),
        );
      },
    );

    it.effect(
      "refreshes sibling checkout PR lists and cross-project references routed to another serving project",
      () => {
        const origin = Story.Host.define("environment-1", {
          label: "Origin",
          httpBaseUrl: "https://origin.example.test",
        });
        const p1 = ProjectId.make("project-1");
        const p2 = ProjectId.make("project-2");
        const p3 = ProjectId.make("project-3");
        const counts = {
          listP1: 0,
          listP2: 0,
          listP3: 0,
          crossDetail: 0,
          crossActivity: 0,
        };
        const crossRef = {
          projectId: p1,
          host: "github.example.com",
          repository: "external/oss",
          number: 9,
        };
        const sharedRef = {
          projectId: p1,
          host: "github.example.com",
          repository: "acme/web",
          number: 1,
        };
        let hub!: RefreshStreamHub;

        const story = Story.make({
          name: "pr-sibling-checkouts-and-serving-project",
          hosts: [origin],
        });

        return story(
          Story.Host.configure(origin, "install sibling and cross-project handlers", (host) => {
            hub = installRefreshStreamHub(host);
            host.setRpcHandler(WS_METHODS.pullRequestsList, ({ socket, request }) =>
              Effect.sync(() => {
                const payload = request.payload as { projectId?: ProjectId };
                if (payload.projectId === p1) counts.listP1 += 1;
                else if (payload.projectId === p2) counts.listP2 += 1;
                else counts.listP3 += 1;
                socket.sendExitSuccess(request.id, encodeListResult(makeListResult([])));
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsDetail, ({ socket, request }) =>
              Effect.sync(() => {
                counts.crossDetail += 1;
                socket.sendExitSuccess(
                  request.id,
                  encodeDetail(
                    makeDetail({
                      projectId: p3,
                      repository: crossRef.repository,
                      number: crossRef.number,
                      state: "open",
                      observedAt: 100,
                    }),
                  ),
                );
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsActivity, ({ socket, request }) =>
              Effect.sync(() => {
                counts.crossActivity += 1;
                socket.sendExitSuccess(request.id, encodeActivity(makeActivity()));
              }),
            );
          }),
          Story.Client.registerBearer(origin),
          Story.Client.awaitConnected(origin),
          Story.do(
            "verify sibling checkout list and canonical serving project refreshes",
            (state) =>
              Effect.gen(function* () {
                const { atoms } = yield* makePullRequestAtoms(state);
                const registry = yield* makeScopedRegistry();
                const listP1 = atoms.list({
                  environmentId: origin.environmentId,
                  input: { state: "open", projectId: p1 },
                });
                const listP2 = atoms.list({
                  environmentId: origin.environmentId,
                  input: { state: "open", projectId: p2 },
                });
                const listP3 = atoms.list({
                  environmentId: origin.environmentId,
                  input: { state: "open", projectId: p3 },
                });
                const crossDetail = atoms.detail({
                  environmentId: origin.environmentId,
                  input: crossRef,
                });
                const crossActivity = atoms.activity({
                  environmentId: origin.environmentId,
                  input: crossRef,
                });
                const mounted: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<object, unknown>>> =
                  [listP1, listP2, listP3, crossDetail, crossActivity];
                for (const atom of mounted) {
                  registry.mount(atom);
                  yield* Effect.promise(() => executeAtomQuery(registry, atom));
                }
                yield* Deferred.await(hub.subscribed);
                const publishRefresh = makeRefreshStreamDriver(
                  hub,
                  registry,
                  atoms.refreshes({ environmentId: origin.environmentId, input: {} }),
                );
                expect(counts).toEqual({
                  listP1: 1,
                  listP2: 1,
                  listP3: 1,
                  crossDetail: 1,
                  crossActivity: 1,
                });

                yield* publishRefresh(
                  {
                    revision: 1,
                    scope: {
                      projectId: p1,
                      projectIds: [p1, p2],
                      repositories: [{ host: "github.example.com", repository: "acme/web" }],
                      reference: sharedRef,
                    },
                    reason: "mutation",
                  },
                  1,
                  mounted,
                );
                expect(counts).toEqual({
                  listP1: 2,
                  listP2: 2,
                  listP3: 1,
                  crossDetail: 1,
                  crossActivity: 1,
                });

                yield* publishRefresh(
                  {
                    revision: 2,
                    scope: {
                      projectId: p3,
                      projectIds: [p3],
                      repositories: [{ host: "github.example.com", repository: "acme/api" }],
                    },
                    reason: "turn",
                  },
                  2,
                  mounted,
                );
                expect(counts).toEqual({
                  listP1: 2,
                  listP2: 2,
                  listP3: 1,
                  crossDetail: 2,
                  crossActivity: 2,
                });
              }),
          ),
        );
      },
    );

    it.effect(
      "refreshes standalone cross-project stack readers before detail answers and narrows once serving project is known",
      () => {
        const origin = Story.Host.define("environment-1", {
          label: "Origin",
          httpBaseUrl: "https://origin.example.test",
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
        let stackReads = 0;
        let detailReads = 0;
        let hub!: RefreshStreamHub;

        const story = Story.make({
          name: "pr-standalone-stack-serving-project-narrowing",
          hosts: [origin],
        });

        return story(
          Story.Host.configure(origin, "install stack and detail handlers", (host) => {
            hub = installRefreshStreamHub(host);
            host.setRpcHandler(WS_METHODS.pullRequestsStack, ({ socket, request }) =>
              Effect.sync(() => {
                stackReads += 1;
                socket.sendExitSuccess(request.id, encodeStack(null));
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsDetail, ({ socket, request }) =>
              Effect.sync(() => {
                detailReads += 1;
                socket.sendExitSuccess(
                  request.id,
                  encodeDetail(
                    makeDetail({
                      projectId: p2,
                      repository: crossRef.repository,
                      number: crossRef.number,
                      state: "open",
                      observedAt: 100,
                    }),
                  ),
                );
              }),
            );
          }),
          Story.Client.registerBearer(origin),
          Story.Client.awaitConnected(origin),
          Story.do(
            "observe stack narrowing once detail reveals canonical serving project",
            (state) =>
              Effect.gen(function* () {
                const { atomRuntime, atoms } = yield* makePullRequestAtoms(state);
                const registry = yield* makeScopedRegistry();
                const stacks = createPullRequestStackAtomFamily(atomRuntime, atoms.refreshes);
                const stackAtom = stacks({
                  environmentId: origin.environmentId,
                  input: crossRef,
                });
                const unmountStack = registry.mount(stackAtom);
                yield* Effect.addFinalizer(() => Effect.sync(unmountStack));
                yield* Effect.promise(() => executeAtomQuery(registry, stackAtom));
                yield* Deferred.await(hub.subscribed);
                const publishRefresh = makeRefreshStreamDriver(
                  hub,
                  registry,
                  atoms.refreshes({ environmentId: origin.environmentId, input: {} }),
                );
                expect(stackReads).toBe(1);

                yield* publishRefresh(
                  {
                    revision: 1,
                    scope: {
                      projectId: p2,
                      projectIds: [p2],
                      repositories: [{ host: "github.example.com", repository: "acme/api" }],
                    },
                    reason: "turn",
                  },
                  1,
                  [stackAtom],
                );
                expect(stackReads).toBe(2);

                yield* publishRefresh(
                  {
                    revision: 2,
                    scope: {
                      projectId: p4,
                      projectIds: [p4],
                      repositories: [{ host: "gitlab.example.com", repository: "acme/ops" }],
                    },
                    reason: "turn",
                  },
                  2,
                  [stackAtom],
                );
                expect(stackReads).toBe(2);

                const detailAtom = atoms.detail({
                  environmentId: origin.environmentId,
                  input: crossRef,
                });
                const unmountDetail = registry.mount(detailAtom);
                yield* Effect.addFinalizer(() => Effect.sync(unmountDetail));
                yield* Effect.promise(() => executeAtomQuery(registry, detailAtom));
                expect(detailReads).toBe(1);

                yield* publishRefresh(
                  {
                    revision: 3,
                    scope: {
                      projectId: p3,
                      projectIds: [p3],
                      repositories: [{ host: "github.example.com", repository: "acme/other" }],
                    },
                    reason: "turn",
                  },
                  3,
                  [stackAtom, detailAtom],
                );
                expect(stackReads).toBe(2);

                yield* publishRefresh(
                  {
                    revision: 4,
                    scope: {
                      projectId: p2,
                      projectIds: [p2],
                      repositories: [{ host: "github.example.com", repository: "acme/api" }],
                    },
                    reason: "turn",
                  },
                  4,
                  [stackAtom, detailAtom],
                );
                expect(stackReads).toBe(3);
                expect(detailReads).toBe(2);
              }),
          ),
        );
      },
    );

    it.effect(
      "refreshes standalone preview and activity readers on same-host turns before serving project is known and narrows once preview answers",
      () => {
        const origin = Story.Host.define("environment-1", {
          label: "Origin",
          httpBaseUrl: "https://origin.example.test",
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
        let activityReads = 0;
        let previewCardReads = 0;
        let hub!: RefreshStreamHub;

        const story = Story.make({
          name: "pr-standalone-preview-and-activity-narrowing",
          hosts: [origin],
        });

        return story(
          Story.Host.configure(origin, "install activity and preview handlers", (host) => {
            hub = installRefreshStreamHub(host);
            host.setRpcHandler(WS_METHODS.pullRequestsActivity, ({ socket, request }) =>
              Effect.sync(() => {
                activityReads += 1;
                socket.sendExitSuccess(request.id, encodeActivity(makeActivity()));
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsPreview, ({ socket, request }) =>
              Effect.sync(() => {
                previewCardReads += 1;
                socket.sendExitSuccess(
                  request.id,
                  encodePreview(
                    makePreview({
                      projectId: p2,
                      repository: crossRef.repository,
                      number: crossRef.number,
                      title: "External OSS PR",
                      url: "https://github.example.com/external/oss/pull/9",
                    }),
                  ),
                );
              }),
            );
          }),
          Story.Client.registerBearer(origin),
          Story.Client.awaitConnected(origin),
          Story.do("observe activity + previewCard narrowing on serving project p2", (state) =>
            Effect.gen(function* () {
              const { atoms } = yield* makePullRequestAtoms(state);
              const registry = yield* makeScopedRegistry();
              const activityAtom = atoms.activity({
                environmentId: origin.environmentId,
                input: crossRef,
              });
              const unmountActivity = registry.mount(activityAtom);
              yield* Effect.addFinalizer(() => Effect.sync(unmountActivity));
              yield* Effect.promise(() => executeAtomQuery(registry, activityAtom));
              yield* Deferred.await(hub.subscribed);
              const publishRefresh = makeRefreshStreamDriver(
                hub,
                registry,
                atoms.refreshes({ environmentId: origin.environmentId, input: {} }),
              );
              expect(activityReads).toBe(1);

              yield* publishRefresh(
                {
                  revision: 1,
                  scope: {
                    projectId: p2,
                    projectIds: [p2],
                    repositories: [{ host: "github.example.com", repository: "acme/api" }],
                  },
                  reason: "turn",
                },
                1,
                [activityAtom],
              );
              expect(activityReads).toBe(2);

              yield* publishRefresh(
                {
                  revision: 2,
                  scope: {
                    projectId: p4,
                    projectIds: [p4],
                    repositories: [{ host: "gitlab.example.com", repository: "acme/ops" }],
                  },
                  reason: "turn",
                },
                2,
                [activityAtom],
              );
              expect(activityReads).toBe(2);

              const previewCardAtom = atoms.previewCard({
                environmentId: origin.environmentId,
                input: crossRef,
              });
              const unmountPreview = registry.mount(previewCardAtom);
              yield* Effect.addFinalizer(() => Effect.sync(unmountPreview));
              yield* Effect.promise(() => executeAtomQuery(registry, previewCardAtom));
              expect(previewCardReads).toBe(1);

              yield* publishRefresh(
                {
                  revision: 3,
                  scope: {
                    projectId: p3,
                    projectIds: [p3],
                    repositories: [{ host: "github.example.com", repository: "acme/other" }],
                  },
                  reason: "turn",
                },
                3,
                [activityAtom, previewCardAtom],
              );
              expect(activityReads).toBe(2);
              expect(previewCardReads).toBe(1);

              yield* publishRefresh(
                {
                  revision: 4,
                  scope: {
                    projectId: p2,
                    projectIds: [p2],
                    repositories: [{ host: "github.example.com", repository: "acme/api" }],
                  },
                  reason: "turn",
                },
                4,
                [activityAtom, previewCardAtom],
              );
              expect(activityReads).toBe(3);
              expect(previewCardReads).toBe(2);
            }),
          ),
        );
      },
    );

    it.effect(
      "keeps cross-project linked summaries refreshable after alternate-routed rewrites and narrows on origin fallback",
      () => {
        const origin = Story.Host.define("environment-1", {
          label: "Origin",
          httpBaseUrl: "https://origin.example.test",
        });
        const local = Story.Host.define("local-environment", {
          label: "Local",
          httpBaseUrl: "http://localhost:3773",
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
        let hub!: RefreshStreamHub;

        const story = Story.make({
          name: "pr-alternate-routed-linked-summary-narrowing",
          hosts: [origin, local],
        });

        return story(
          Story.Host.configure(origin, "install origin summary and refresh stream", (host) => {
            hub = installRefreshStreamHub(host);
            host.setRpcHandler(WS_METHODS.pullRequestsRouting, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitSuccess(
                  request.id,
                  encodeRoutingResult(
                    makeRoutingResult({
                      host: "github.example.com",
                      viewer: "maria",
                      accountId: "123",
                      projectTitle: "Origin checkout P2",
                      workspaceRoot: "/srv/p2",
                    }),
                  ),
                );
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsSummary, ({ socket, request }) =>
              Effect.sync(() => {
                originReads += 1;
                socket.sendExitSuccess(
                  request.id,
                  encodeSummary(
                    makeSummary({
                      projectId: p2,
                      repository: crossRef.repository,
                      number: crossRef.number,
                      state: "open",
                      observedAt: 200 + originReads,
                    }),
                  ),
                );
              }),
            );
            host.setRpcHandler(WS_METHODS.pullRequestsReportState, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitSuccess(request.id, null);
              }),
            );
          }),
          Story.Host.configure(local, "install local alternate summary handler", (host) => {
            host.setRpcHandler(WS_METHODS.pullRequestsRoutingIdentity, ({ socket, request }) =>
              Effect.sync(() => {
                socket.sendExitSuccess(
                  request.id,
                  encodeRoutingIdentity(
                    makeRoutingIdentity({
                      host: "github.example.com",
                      viewer: "maria",
                      accountId: "123",
                    }),
                  ),
                );
              }),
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
          Story.Client.registerBearer(local),
          Story.Client.awaitConnected(origin),
          Story.Client.awaitConnected(local),
          Story.do(
            "route summary via alternate, fall back to origin, and verify narrowing",
            (state) =>
              Effect.gen(function* () {
                yield* setRoutingPermission(state, origin.environmentId, "read-write");
                yield* setRoutingPermission(state, local.environmentId, "read-write");
                const { atomRuntime, atoms } = yield* makePullRequestAtoms(state);
                const registry = yield* makeScopedRegistry();
                const linkedSummaries = createLinkedPullRequestSummaryAtomFamily(
                  atomRuntime,
                  atoms.refreshes,
                );
                const summaryAtom = linkedSummaries({
                  environmentId: origin.environmentId,
                  input: crossRef,
                });
                const unmountSummary = registry.mount(summaryAtom);
                yield* Effect.addFinalizer(() => Effect.sync(unmountSummary));
                const routedSummary = yield* Effect.promise(() =>
                  executeAtomQuery(registry, summaryAtom),
                );
                expect(routedSummary._tag).toBe("Success");
                if (routedSummary._tag === "Success") {
                  expect(routedSummary.value.projectId).toBe(p1);
                }
                yield* Deferred.await(hub.subscribed);
                const publishRefresh = makeRefreshStreamDriver(
                  hub,
                  registry,
                  atoms.refreshes({ environmentId: origin.environmentId, input: {} }),
                );
                expect(alternateReads).toBe(1);
                expect(originReads).toBe(0);

                yield* publishRefresh(
                  {
                    revision: 1,
                    scope: {
                      projectId: p2,
                      projectIds: [p2],
                      repositories: [{ host: "github.example.com", repository: "acme/api" }],
                    },
                    reason: "turn",
                  },
                  1,
                  [summaryAtom],
                );
                expect(alternateReads).toBe(2);
                expect(originReads).toBe(0);

                yield* publishRefresh(
                  {
                    revision: 2,
                    scope: {
                      projectId: p4,
                      projectIds: [p4],
                      repositories: [{ host: "gitlab.example.com", repository: "acme/ops" }],
                    },
                    reason: "turn",
                  },
                  2,
                  [summaryAtom],
                );
                expect(alternateReads).toBe(2);
                expect(originReads).toBe(0);

                alternateAvailable = false;
                yield* publishRefresh(
                  {
                    revision: 3,
                    scope: {
                      projectId: p2,
                      projectIds: [p2],
                      repositories: [{ host: "github.example.com", repository: "acme/api" }],
                    },
                    reason: "turn",
                  },
                  3,
                  [summaryAtom],
                );
                expect(originReads).toBe(1);
                const fallbackResult = registry.get(summaryAtom);
                expect(fallbackResult._tag).toBe("Success");
                if (fallbackResult._tag === "Success") {
                  expect(fallbackResult.value.projectId).toBe(p2);
                }

                yield* publishRefresh(
                  {
                    revision: 4,
                    scope: {
                      projectId: p3,
                      projectIds: [p3],
                      repositories: [{ host: "github.example.com", repository: "acme/other" }],
                    },
                    reason: "turn",
                  },
                  4,
                  [summaryAtom],
                );
                expect(originReads).toBe(1);

                yield* publishRefresh(
                  {
                    revision: 5,
                    scope: {
                      projectId: p2,
                      projectIds: [p2],
                      repositories: [{ host: "github.example.com", repository: "acme/api" }],
                    },
                    reason: "turn",
                  },
                  5,
                  [summaryAtom],
                );
                expect(originReads).toBe(2);
              }),
          ),
        );
      },
    );

    it.effect(
      "shares one linked-thread refresh stream across pull request and issue atoms and skips identical emissions",
      () =>
        Effect.gen(function* () {
          const origin = Story.Host.define("environment-1", {
            label: "Origin",
            httpBaseUrl: "https://origin.example.test",
            capabilities: { repositoryIdentity: true, linkedThreadRefreshes: true },
          });
          let refreshSubscriptions = 0;
          const prReads = yield* Queue.unbounded<void>();
          const issueReads = yield* Queue.unbounded<void>();
          const linkSubscribed = yield* Queue.unbounded<number>();
          const activeLinkStreams = new Map<FakeWebSocket, Set<string | number>>();
          let hub!: RefreshStreamHub;

          const pushLinkRevision = (revision: number) => {
            for (const [socket, reqIds] of activeLinkStreams) {
              if (socket.readyState !== FakeWebSocket.OPEN) continue;
              for (const reqId of reqIds) {
                socket.sendChunk(reqId, [revision]);
              }
            }
          };

          const story = Story.make({
            name: "pr-and-issue-shared-linked-thread-refresh-stream",
            hosts: [origin],
          });

          return yield* story(
            Story.Host.configure(
              origin,
              "install linked-thread refresh stream and query handlers",
              (host) => {
                hub = installRefreshStreamHub(host);
                host.setRpcHandler(
                  WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes,
                  ({ socket, request, interrupted }) => {
                    refreshSubscriptions += 1;
                    let reqIds = activeLinkStreams.get(socket);
                    if (reqIds === undefined) {
                      reqIds = new Set();
                      activeLinkStreams.set(socket, reqIds);
                    }
                    reqIds.add(request.id);
                    Queue.offerUnsafe(linkSubscribed, refreshSubscriptions);
                    return Deferred.await(interrupted).pipe(
                      Effect.ensuring(
                        Effect.sync(() => {
                          activeLinkStreams.get(socket)?.delete(request.id);
                          if (activeLinkStreams.get(socket)?.size === 0) {
                            activeLinkStreams.delete(socket);
                          }
                        }),
                      ),
                    );
                  },
                );
                host.setRpcHandler(WS_METHODS.pullRequestsLinkedThreads, ({ socket, request }) =>
                  Effect.sync(() => {
                    Queue.offerUnsafe(prReads, undefined);
                    socket.sendExitSuccess(request.id, encodeLinkedThreads({ threads: [] }));
                  }),
                );
                host.setRpcHandler(WS_METHODS.issuesLinkedThreads, ({ socket, request }) =>
                  Effect.sync(() => {
                    Queue.offerUnsafe(issueReads, undefined);
                    socket.sendExitSuccess(request.id, encodeIssueLinkedThreads({ threads: [] }));
                  }),
                );
              },
            ),
            Story.Client.registerBearer(origin),
            Story.Client.awaitConnected(origin),
            Story.do(
              "verify shared stream dedup, reconnect reset, and ref-scoped PR refresh",
              (state) =>
                Effect.gen(function* () {
                  const { atomRuntime, atoms: pullRequests } = yield* makePullRequestAtoms(state);
                  const issues = createIssueEnvironmentAtoms(atomRuntime);
                  const sessions = createEnvironmentSessionAtoms(atomRuntime);
                  const registry = yield* makeScopedRegistry();

                  // Warm the real initialConfigValueAtom so capability detection is active from mount.
                  const configAtom = sessions.initialConfigValueAtom(origin.environmentId);
                  const unmountConfig = registry.mount(configAtom);
                  yield* Effect.addFinalizer(() => Effect.sync(unmountConfig));
                  yield* awaitAtomMatch(
                    registry,
                    configAtom,
                    (config) => config?.environment.capabilities.linkedThreadRefreshes === true,
                  );

                  const prLinkedAtom = pullRequests.linkedThreads({
                    environmentId: origin.environmentId,
                    input: ACTION_REFERENCE,
                  });
                  const issueLinkedAtom = issues.linkedThreads({
                    environmentId: origin.environmentId,
                    input: {
                      tracker: IssueTrackerKind.make("github"),
                      host: "github.com",
                      scope: "acme/web",
                      key: "42",
                    },
                  });
                  const unsubPr = registry.mount(prLinkedAtom);
                  const unsubIssue = registry.mount(issueLinkedAtom);
                  yield* Effect.addFinalizer(() =>
                    Effect.sync(() => {
                      unsubPr();
                      unsubIssue();
                    }),
                  );

                  yield* Queue.take(prReads);
                  yield* Queue.take(issueReads);
                  expect(yield* Queue.take(linkSubscribed)).toBe(1);
                  expect(refreshSubscriptions).toBe(1);

                  pushLinkRevision(1);
                  yield* Queue.take(prReads);
                  yield* Queue.take(issueReads);
                  expect(refreshSubscriptions).toBe(1);

                  // Re-emitting config snapshot and duplicate revision 1 within the same session must not refetch either query.
                  const host = state.host(origin);
                  host.pushServerConfig({
                    version: 1,
                    type: "snapshot",
                    config: host.serverConfig,
                  });
                  pushLinkRevision(1);
                  for (let i = 0; i < 8; i += 1) yield* Effect.yieldNow;
                  expect(yield* Queue.size(prReads)).toBe(0);
                  expect(yield* Queue.size(issueReads)).toBe(0);

                  // A replacement transport session (reconnect / server restart) emitting revision 1 refreshes both queries.
                  host.dropSockets();
                  yield* state.awaitState(
                    origin.environmentId,
                    (s) => s.phase === "backoff",
                    "backoff after drop",
                  );
                  yield* TestClock.adjust("2 seconds");
                  yield* state.awaitState(
                    origin.environmentId,
                    (s) => s.phase === "connected" && s.generation >= 2,
                    "reconnected gen >= 2",
                  );
                  expect(yield* Queue.take(linkSubscribed)).toBe(2);
                  yield* Queue.take(prReads);
                  yield* Queue.take(issueReads);
                  expect(refreshSubscriptions).toBe(2);

                  pushLinkRevision(1);
                  yield* Queue.take(prReads);
                  yield* Queue.take(issueReads);
                  for (let i = 0; i < 4; i += 1) yield* Effect.yieldNow;
                  expect(yield* Queue.size(prReads)).toBe(0);
                  expect(yield* Queue.size(issueReads)).toBe(0);
                  expect(refreshSubscriptions).toBe(2);

                  yield* Deferred.await(hub.subscribed);
                  const publishRefresh = makeRefreshStreamDriver(
                    hub,
                    registry,
                    pullRequests.refreshes({ environmentId: origin.environmentId, input: {} }),
                  );
                  const mounted = [prLinkedAtom, issueLinkedAtom];

                  // Another PR's update leaves this PR's linked threads and the issue view alone.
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

                  // This PR's own update refetches only its linked threads.
                  yield* publishRefresh(
                    {
                      revision: 2,
                      scope: { projectId: ACTION_REFERENCE.projectId, reference: ACTION_REFERENCE },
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
          );
        }),
    );
  });
});
