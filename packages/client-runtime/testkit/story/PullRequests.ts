import { ProjectId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { IssueLinkedThreadsResult } from "@t3tools/contracts/issue";
import {
  PullRequestActivity,
  PullRequestChecks,
  PullRequestDetail,
  PullRequestLabelCandidateList,
  PullRequestLinkedThreadsResult,
  PullRequestListResult,
  PullRequestListStatsResult,
  PullRequestOperationError,
  PullRequestPreview,
  PullRequestReviewerCandidateList,
  PullRequestRefreshSignal,
  PullRequestRoutingIdentityResult,
  PullRequestRoutingResult,
  PullRequestStack,
  PullRequestSummary,
  PullRequestUnavailableError,
  type PullRequestActionInput,
  type PullRequestInvalidateInput,
  type PullRequestListEntry,
  type PullRequestListInput,
  type PullRequestListStatsInput,
  type PullRequestRef,
  type PullRequestRefreshSignal as PullRequestRefreshSignalType,
  type PullRequestCommentInput,
  type PullRequestThreadComment,
  type PullRequestThreadResolutionInput,
  type PullRequestUpdateInput,
} from "@t3tools/contracts/pullRequest";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { expect } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as PullRequestRefreshes from "../../src/state/pullRequestRefreshes.ts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  BearerConnectionCredential,
  SshConnectionProfile,
  SshConnectionRegistration,
} from "../../src/connection/catalog.ts";
import { ConnectionTransientError, SshConnectionTarget } from "../../src/connection/model.ts";
import * as ConnectionProfileStore from "../../src/connection/profileStore.ts";
import {
  PullRequestRoutingPermissions,
  type PullRequestRoutingPermission,
} from "../../src/connection/pullRequestRoutingPermissions.ts";
import type * as EnvironmentRegistry from "../../src/connection/registry.ts";
import type * as EnvironmentSupervisor from "../../src/connection/supervisor.ts";
// oxlint-disable-next-line t3code/no-rpc-permission-bypass -- testkit wires real command permission guard for direct router stories
import { RpcPermissionGuard } from "../../src/rpc/client.ts";
import { createCommandPermissions } from "../../src/state/commandPermissions.ts";
import { createIssueEnvironmentAtoms } from "../../src/state/issues.ts";
import {
  applyPullRequestSummaryEdits,
  createLinkedPullRequestSummaryAtomFamily,
  createPullRequestEnvironmentAtoms,
  createPullRequestStackAtomFamily,
  editHeldPullRequestListEntries,
  heldPullRequestListEntriesAtom,
  pullRequestHostAnswer,
  pullRequestPagedReplies,
  pullRequestPendingEditsAtom,
  withPagedReplies,
  pullRequestPendingEditsFor,
  type PullRequestAnswerHandlers,
} from "../../src/state/pullRequests.ts";
import { createPullRequestRouter } from "../../src/state/pullRequestRouting.ts";
import {
  executeAtomQuery,
  queryPersistenceKey,
  type AtomCommand,
} from "../../src/state/runtime.ts";
import { createEnvironmentSessionAtoms } from "../../src/state/session.ts";
import { FakeWebSocket, type FakeHost, type HostRpcHandler } from "../FakeHost.ts";
import { Host, doStep, expectStep } from "./Actors.ts";
import {
  ClientStoryStepError,
  atomRegistry,
  awaitAtom,
  awaitAtomSettled,
  awaitAtomSuccess,
  createStoryStore,
  makeAtomRuntime,
  recordRpcStream,
  useFakePollingTimers,
  type ClientStoryState,
  type HostRef,
  type RpcStreamRecorder,
  type StoryRuntimeServices,
  type StoryStep,
} from "./Runner.ts";

const enc = {
  routing: Schema.encodeSync(PullRequestRoutingResult),
  routingIdentity: Schema.encodeSync(PullRequestRoutingIdentityResult),
  summary: Schema.encodeSync(PullRequestSummary),
  detail: Schema.encodeSync(PullRequestDetail),
  preview: Schema.encodeSync(PullRequestPreview),
  list: Schema.encodeSync(PullRequestListResult),
  listStats: Schema.encodeSync(PullRequestListStatsResult),
  activity: Schema.encodeSync(PullRequestActivity),
  checks: Schema.encodeSync(Schema.NullOr(PullRequestChecks)),
  stack: Schema.encodeSync(Schema.NullOr(PullRequestStack)),
  labelCandidates: Schema.encodeSync(PullRequestLabelCandidateList),
  reviewerCandidates: Schema.encodeSync(PullRequestReviewerCandidateList),
  linkedThreads: Schema.encodeSync(PullRequestLinkedThreadsResult),
  issueLinkedThreads: Schema.encodeSync(IssueLinkedThreadsResult),
  refreshSignal: Schema.encodeSync(PullRequestRefreshSignal),
  prError: Schema.encodeSync(PullRequestOperationError),
  prUnavailable: Schema.encodeSync(PullRequestUnavailableError),
};
const decodeJsonUnknown = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const ORIGIN_HOST = Host.define("environment-1", {
  label: "Origin",
  httpBaseUrl: "https://origin.example.test",
});
const LOCAL_HOST = Host.define("local-environment", {
  label: "Local",
  httpBaseUrl: "http://localhost:3773",
});
const LOCAL_ORIGIN_HOST = Host.define("local-origin", {
  label: "Local origin",
  httpBaseUrl: "http://localhost:3774",
});

const ACTION_REFERENCE: PullRequestRef = {
  projectId: ProjectId.make("project-1"),
  host: "github.example.com",
  repository: "acme/web",
  number: 1,
};

const GITHUB_PROVIDER = SourceControlProviderKind.make("github");
const DEFAULT_ACTIONS = ["merge", "close", "reopen", "ready", "draft"] as const;
const DEFAULT_VERDICTS = ["comment", "approve", "request-changes"] as const;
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
const BASE_BRANCHES = { provider: GITHUB_PROVIDER, headBranch: "feature", baseBranch: "main" };

const makeSummary = (overrides: Partial<PullRequestSummary> = {}): PullRequestSummary => ({
  ...BASE_BRANCHES,
  ...BASE_PR_FIELDS,
  ...overrides,
});

const makeDetail = (overrides: Partial<PullRequestDetail> = {}): PullRequestDetail => ({
  ...BASE_BRANCHES,
  ...BASE_PR_FIELDS,
  capabilities: {
    diff: true,
    comment: true,
    actions: [...DEFAULT_ACTIONS],
    mergeMethods: ["merge", "squash", "rebase"],
    search: true,
    review: { inlineComment: true, reply: true, resolve: true, verdicts: [...DEFAULT_VERDICTS] },
    reviewers: { request: true, listCandidates: true },
    labels: true,
    stackActions: false,
  },
  viewerPermissions: {
    actions: [...DEFAULT_ACTIONS],
    comment: true,
    resolve: true,
    verdicts: [...DEFAULT_VERDICTS],
    requestReviewers: true,
    labels: true,
  },
  projectTitle: "Web",
  workspaceRoot: "/srv/source/repo",
  body: "Initial body",
  author: null,
  mergeability: "unknown",
  additions: 0,
  deletions: 0,
  changedFiles: 1,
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
  ...BASE_BRANCHES,
  ...BASE_PR_FIELDS,
  host: ACTION_REFERENCE.host ?? "github.example.com",
  projectTitle: "Web",
  author: null,
  mergeability: "unknown",
  additions: 0,
  deletions: 0,
  createdAt: "2026-10-27T08:00:00Z",
  viewerReviewRequested: false,
  labels: [],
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

const holdUntilInterrupted: HostRpcHandler = ({ interrupted }) =>
  Deferred.await(interrupted).pipe(Effect.ensuring(Effect.void));

const valueOf = <A>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, unknown>>,
): A => Option.getOrThrow(AsyncResult.value(registry.get(atom)));

const extractFailure = (exit: Exit.Exit<unknown, unknown>): unknown => {
  if (!Exit.isFailure(exit)) return undefined;
  const reason = exit.cause.reasons[0];
  return reason?._tag === "Fail"
    ? reason.error
    : reason?._tag === "Die"
      ? reason.defect
      : exit.cause;
};

const replyOk = (socket: FakeWebSocket, id: string | number, value: unknown) => {
  if (socket.readyState === FakeWebSocket.OPEN) socket.sendExitSuccess(id, value);
};

const failPr = (socket: FakeWebSocket, id: string | number, error: PullRequestOperationError) =>
  socket.sendExitFail(id, enc.prError(error));

const incMap = <K>(map: Map<K, number>, key: K) => map.set(key, (map.get(key) ?? 0) + 1);

const requireMap = <K, V>(map: ReadonlyMap<K, V>, key: K, message: string): V => {
  const value = map.get(key);
  if (value === undefined) throw new Error(message);
  return value;
};

const pushToRecorder = <Item>(recorder: RpcStreamRecorder<Item>, item: Item) =>
  Effect.forEach(
    recorder.all,
    (sub) =>
      Effect.gen(function* () {
        if (sub.socket.readyState !== FakeWebSocket.OPEN) return;
        if (yield* Deferred.isDone(sub.closed)) return;
        sub.send(item);
      }),
    { discard: true },
  );

const awaitSubCount = (
  recorder: { readonly all: ReadonlyArray<unknown>; readonly take: () => Effect.Effect<unknown> },
  minCount: number,
) =>
  Effect.gen(function* () {
    while (recorder.all.length < minCount) yield* recorder.take();
  });

const defaultHostConfig = (traceLabel: string) => {
  const routingIdentity: PullRequestRoutingIdentityResult = {
    host: "github.com",
    provider: GITHUB_PROVIDER,
    viewer: "maria-rcks",
    accountId: "123",
  };
  return {
    traceLabel,
    role: "origin" as "origin" | "alternate" | "symmetric",
    routingResult: {
      ...routingIdentity,
      projectTitle: "source project",
      workspaceRoot: "/srv/source/repo",
    } as PullRequestRoutingResult,
    routingIdentity,
    summary: makeSummary(),
    detail: makeDetail(),
    preview: makePreview(),
    listRow: makeListEntry(),
    stack: null as PullRequestStack | null,
    labelCandidates: { candidates: [], truncated: false } as PullRequestLabelCandidateList,
    reviewerCandidates: { candidates: [], truncated: false } as PullRequestReviewerCandidateList,
    comments: [] as PullRequestActivity["comments"],
    commentsTruncated: false,
    topLevelCommentsTruncated: undefined as boolean | undefined,
    reviewThreads: [] as PullRequestActivity["reviewThreads"],
    overviewThreads: [] as NonNullable<PullRequestActivity["overviewThreads"]>,
    reviewers: undefined as PullRequestActivity["reviewers"],
    unsupportedRouting: false,
    providerUnsupportedRouting: false,
    failSummary: null as PullRequestOperationError | null,
    failMutation: null as PullRequestOperationError | null,
    failRunActionOnExpectedAccountId: null as {
      readonly expectedAccountId: string;
      readonly error: PullRequestOperationError;
    } | null,
    runActionReply: "null" as "null" | "summary-reply" | "update-state-and-push-refresh",
    actionReply: ACTION_REPLY,
    gate: null as "routing" | "routingIdentity" | "mutations" | "invalidation" | null,
    gateDetailOnRead: null as number | null,
    hold: null as "detail" | "summary" | "stack" | "checksAfterFirst" | null,
    incrementObservedAtOnRead: false,
    listEmptyForMerged: false,
    listEmptyWhenProjectScoped: false,
    crossRepo: null as {
      readonly repository: string;
      readonly servingProject: ProjectId;
      readonly previewTitle?: string;
      readonly previewUrl?: string;
    } | null,
    symmetricOrigin: null as EnvironmentId | null,
  };
};

type HostSimConfig = ReturnType<typeof defaultHostConfig>;
type HostSimOptions = Partial<Omit<HostSimConfig, "routingResult" | "routingIdentity">> & {
  readonly routingResult?: Partial<PullRequestRoutingResult>;
  readonly routingIdentity?: Partial<PullRequestRoutingIdentityResult>;
  readonly patchDetail?: Partial<PullRequestDetail>;
  readonly refreshStream?: "none" | "silent" | "hub";
  readonly linkedThreadRefreshStream?: boolean;
};

const makeGate = () => ({
  started: Deferred.makeUnsafe<void>(),
  release: Deferred.makeUnsafe<void>(),
  settled: Deferred.makeUnsafe<void>(),
});
const makeGates = () => ({
  probe: makeGate(),
  secondOriginProbe: makeGate(),
  invalidation: makeGate(),
  detail: makeGate(),
  mutation: makeGate(),
  stackRead: makeGate(),
});
type HostGateName = keyof ReturnType<typeof makeGates>;

const SCALAR_COUNTS = {
  totalReads: 0,
  detail: 0,
  crossDetail: 0,
  activity: 0,
  reviewerCandidates: 0,
  listStats: 0,
  stack: 0,
  preview: 0,
  summary: 0,
};
type ScalarCountKey = keyof typeof SCALAR_COUNTS;
const SCALAR_COUNT_KEYS = Object.keys(SCALAR_COUNTS) as ReadonlyArray<ScalarCountKey>;

const makeHostCounts = () => ({
  ...SCALAR_COUNTS,
  checks: 0,
  detailByNumber: new Map<number, number>(),
  listByProject: new Map<string, number>(),
});

const makeHostSim = (environmentId: EnvironmentId, traceLabel: string) =>
  Effect.gen(function* () {
    return {
      environmentId,
      config: defaultHostConfig(traceLabel),
      multiClientRevision: 0,
      refreshStream: undefined as RpcStreamRecorder<PullRequestRefreshSignalType> | undefined,
      linkedThreadStream: undefined as RpcStreamRecorder<number> | undefined,
      refreshSubOffset: 0,
      readLog: [] as Array<string>,
      counts: makeHostCounts(),
      reportedStates: yield* Queue.unbounded<unknown>(),
      prLinkedReads: yield* Queue.unbounded<void>(),
      issueLinkedReads: yield* Queue.unbounded<void>(),
      gates: makeGates(),
    };
  });

type HostSim = Effect.Success<ReturnType<typeof makeHostSim>>;
type PullRequestAtoms = ReturnType<
  typeof createPullRequestEnvironmentAtoms<StoryRuntimeServices, never>
>;
type IssueAtoms = ReturnType<typeof createIssueEnvironmentAtoms<StoryRuntimeServices, never>>;
type RunActionInput = Parameters<PullRequestAtoms["runAction"]["run"]>[1]["input"];
type SetLabelsInput = Parameters<PullRequestAtoms["setLabels"]["run"]>[1]["input"];
type IssueLinkedThreadsInput = Parameters<IssueAtoms["linkedThreads"]>[0]["input"];

type RequestReviewersInput = Parameters<PullRequestAtoms["requestReviewers"]["run"]>[1]["input"];

type RoutedInputs = {
  readonly runAction: PullRequestActionInput;
  readonly summary: PullRequestRef;
  readonly detail: PullRequestRef;
  readonly invalidate: PullRequestInvalidateInput;
};
type MutationInputs = {
  readonly runAction: RunActionInput;
  readonly update: PullRequestUpdateInput;
  readonly setLabels: SetLabelsInput;
  readonly requestReviewers: RequestReviewersInput;
  readonly setThreadResolution: PullRequestThreadResolutionInput;
  readonly comment: PullRequestCommentInput;
  readonly replyToThread: Parameters<PullRequestAtoms["replyToThread"]["run"]>[1]["input"];
};

interface MountedAtomEntry {
  readonly atom: Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>;
  readonly awaitResult: (suspendOnWaiting?: boolean) => Effect.Effect<void, ClientStoryStepError>;
  readonly answeredAtom?: Atom.Atom<boolean>;
  readonly unmount?: () => void;
}

const makeMountedEntry = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  answeredAtom?: Atom.Atom<boolean>,
): MountedAtomEntry => ({
  atom,
  awaitResult: (suspendOnWaiting) =>
    AtomRegistry.getResult(
      registry,
      atom,
      suspendOnWaiting === undefined ? undefined : { suspendOnWaiting },
    ).pipe(
      Effect.asVoid,
      Effect.mapError(
        (cause) =>
          new ClientStoryStepError({
            message: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
      ),
    ),
  ...(answeredAtom === undefined ? {} : { answeredAtom }),
});

const makeClientSession = (
  state: ClientStoryState,
  scope: Scope.Closeable,
  trackHeld?: {
    readonly listInput: PullRequestListInput;
    readonly initialEntries?: ReadonlyArray<PullRequestListEntry>;
    readonly initialTitle?: string;
  },
) =>
  Effect.gen(function* () {
    const registry = yield* atomRegistry().pipe(Scope.provide(scope));
    // A fresh client starts with its own refresh streams, as a new app session does.
    const atomRuntime = yield* makeAtomRuntime(state, PullRequestRefreshes.layer);
    const actionReplies: Array<{ readonly target: unknown; readonly reply: PullRequestSummary }> =
      [];
    const listAnswers: Array<ReadonlyArray<PullRequestListEntry>> = [];
    const held = {
      observedTitle: trackHeld?.initialTitle ?? "",
      entries: (trackHeld?.initialEntries ?? []) as ReadonlyArray<PullRequestListEntry>,
    };
    const onAnswer: PullRequestAnswerHandlers = {
      actionReply: (target, reply) => Effect.sync(() => void actionReplies.push({ target, reply })),
      list: (_target, value) => Effect.sync(() => void listAnswers.push(value.entries)),
      detail: (_target, detail) => Effect.sync(() => void (held.observedTitle = detail.title)),
      ...(trackHeld === undefined
        ? {}
        : {
            acceptedEdit: (_target, edit) =>
              Effect.sync(() => {
                held.observedTitle = edit.title ?? held.observedTitle;
                held.entries = editHeldPullRequestListEntries(
                  trackHeld.listInput,
                  held.entries,
                  () => [edit],
                );
              }),
          }),
    };
    return {
      scope,
      atomRuntime,
      atoms: createPullRequestEnvironmentAtoms(atomRuntime, onAnswer),
      issues: createIssueEnvironmentAtoms(atomRuntime),
      sessions: createEnvironmentSessionAtoms(atomRuntime),
      registry,
      mounted: new Map<string, MountedAtomEntry>(),
      routers: new Map<string, ReturnType<typeof createPullRequestRouter>>(),
      inFlight: new Map<string, Fiber.Fiber<Exit.Exit<unknown, unknown>, never>>(),
      actionReplies,
      listAnswers,
      held,
      lastResult: undefined as Exit.Exit<unknown, unknown> | undefined,
      lastForkOutcomes: [] as ReadonlyArray<"Success" | "Failure">,
    };
  });
type ClientSession = Effect.Success<ReturnType<typeof makeClientSession>>;

const makeEmptyTrace = () => ({
  calls: [] as Array<string>,
  mutationInputs: [] as Array<unknown>,
  localIdentityInputs: [] as Array<unknown>,
  summaryAllowStale: [] as Array<boolean | undefined>,
  identities: [] as Array<string>,
  mutations: [] as Array<{
    readonly environment: string;
    readonly action: string;
    readonly expectedAccountId: string | undefined;
    readonly expectedHeadSha: string | undefined;
  }>,
  invalidations: [] as Array<{ readonly environment: string; readonly input: unknown }>,
  alternateContacted: 0,
  probeCount: 0,
  originProbeCount: 0,
});
type StoryTrace = ReturnType<typeof makeEmptyTrace>;

const storyStore = createStoryStore(() => ({
  hosts: new Map<EnvironmentId, HostSim>(),
  clients: new Map<string, ClientSession>(),
  trace: makeEmptyTrace(),
}));

const requireHostSim = (state: ClientStoryState, hostRef: HostRef) =>
  requireMap(
    storyStore.get(state).hosts,
    hostRef.environmentId,
    `Host '${hostRef.environmentId}' not set up`,
  );
const requireClient = (state: ClientStoryState, name = "default") =>
  requireMap(storyStore.get(state).clients, name, `PullRequests client '${name}' is not open`);
const requireMounted = (session: ClientSession, name: string) =>
  requireMap(session.mounted, name, `No mounted PullRequests atom named '${name}'`);
const takeFork = (session: ClientSession, name: string) => {
  const fiber = requireMap(session.inFlight, name, `No in-flight fork named '${name}'`);
  session.inFlight.delete(name);
  return fiber;
};

const closeClientSession = (
  clients: Map<string, ClientSession>,
  name: string,
  expectedScope?: Scope.Closeable,
) =>
  Effect.suspend(() => {
    const existing = clients.get(name);
    if (
      existing === undefined ||
      (expectedScope !== undefined && existing.scope !== expectedScope)
    ) {
      return Effect.void;
    }
    clients.delete(name);
    return Scope.close(existing.scope, Exit.void);
  });

const applyHostOptions = (sim: HostSim, patch: HostSimOptions) => {
  const {
    routingResult,
    routingIdentity,
    patchDetail,
    refreshStream: _r,
    linkedThreadRefreshStream: _l,
    ...direct
  } = patch;
  for (const [key, value] of Object.entries(direct)) {
    if (value !== undefined) (sim.config as unknown as Record<string, unknown>)[key] = value;
  }
  if (routingResult !== undefined) {
    sim.config.routingResult = { ...sim.config.routingResult, ...routingResult };
  }
  if (routingIdentity !== undefined) {
    sim.config.routingIdentity = { ...sim.config.routingIdentity, ...routingIdentity };
  }
  if (patchDetail !== undefined) sim.config.detail = { ...sim.config.detail, ...patchDetail };
  if (patch.gate !== undefined) Object.assign(sim.gates, makeGates());
  if (patch.gateDetailOnRead !== undefined && patch.gateDetailOnRead !== null) {
    sim.gates.detail = makeGate();
  }
  if (patch.hold === "checksAfterFirst") sim.counts.checks = 0;
  if (patch.hold === "stack") sim.gates.stackRead = makeGate();
};

const installHostHandlers = (host: FakeHost, sim: HostSim, trace: StoryTrace) => {
  const cfg = sim.config;
  const isSymmetric = () => cfg.role === "symmetric";
  const waitGate = (name: "probe" | "mutation") =>
    Effect.gen(function* () {
      yield* Deferred.succeed(sim.gates[name].started, undefined);
      yield* Deferred.await(sim.gates[name].release);
    });
  const recordRead = (logLabel: string, countKey?: "summary" | "detail" | "preview") => {
    sim.readLog.push(logLabel);
    sim.counts.totalReads += 1;
    if (countKey !== undefined) sim.counts[countKey] += 1;
  };
  const onSync = (method: string, fn: (payload: unknown) => unknown) =>
    host.setRpcHandler(method, ({ socket, request }) =>
      Effect.sync(() => replyOk(socket, request.id, fn(request.payload))),
    );

  const installProbe = (isIdentity: boolean) =>
    host.setRpcHandler(
      isIdentity ? WS_METHODS.pullRequestsRoutingIdentity : WS_METHODS.pullRequestsRouting,
      ({ socket, request }) =>
        Effect.gen(function* () {
          if (isIdentity) {
            trace.alternateContacted += 1;
            trace.localIdentityInputs.push(request.payload);
          } else {
            trace.originProbeCount += 1;
          }
          trace.identities.push(cfg.traceLabel);
          trace.calls.push(
            isSymmetric()
              ? isIdentity
                ? "alternate-probe"
                : "source-probe"
              : `${cfg.traceLabel}:identity`,
          );
          if (cfg.gate === (isIdentity ? "routingIdentity" : "routing")) {
            trace.probeCount += 1;
            yield* waitGate("probe");
          }
          if (cfg.unsupportedRouting) {
            socket.sendExitDie(
              request.id,
              `Unknown request tag: ${WS_METHODS.pullRequestsRouting}`,
            );
            return;
          }
          if (cfg.providerUnsupportedRouting) {
            socket.sendExitFail(
              request.id,
              enc.prUnavailable(
                new PullRequestUnavailableError({ reason: "provider-unsupported" }),
              ),
            );
            return;
          }
          replyOk(
            socket,
            request.id,
            isIdentity ? enc.routingIdentity(cfg.routingIdentity) : enc.routing(cfg.routingResult),
          );
          if (!isIdentity && cfg.gate !== "routing" && trace.originProbeCount === 2) {
            yield* Deferred.succeed(sim.gates.secondOriginProbe.started, undefined);
          }
        }),
    );

  if (cfg.role !== "alternate") installProbe(false);
  if (cfg.role === "alternate" || isSymmetric()) installProbe(true);

  host.setRpcHandler(WS_METHODS.pullRequestsSummary, ({ socket, request, interrupted }) => {
    if (cfg.hold === "summary")
      return Deferred.await(interrupted).pipe(Effect.ensuring(Effect.void));
    return Effect.sync(() => {
      const payload = (request.payload ?? {}) as { readonly allowStale?: boolean };
      trace.calls.push(`${cfg.traceLabel}:read`);
      trace.summaryAllowStale.push(payload.allowStale);
      if (cfg.failSummary !== null) return failPr(socket, request.id, cfg.failSummary);
      recordRead("summary", "summary");
      const summary = cfg.incrementObservedAtOnRead
        ? { ...cfg.summary, observedAt: (cfg.summary.observedAt ?? 0) + sim.counts.summary }
        : cfg.summary;
      replyOk(socket, request.id, enc.summary(summary));
    });
  });

  host.setRpcHandler(WS_METHODS.pullRequestsDetail, ({ socket, request, interrupted }) => {
    if (cfg.hold === "detail")
      return Deferred.await(interrupted).pipe(Effect.ensuring(Effect.void));
    return Effect.gen(function* () {
      const payload = (request.payload ?? {}) as {
        readonly number?: number;
        readonly repository?: string;
      };
      recordRead("detail", "detail");
      if (cfg.crossRepo !== null && payload.repository === cfg.crossRepo.repository) {
        sim.counts.crossDetail += 1;
        return replyOk(
          socket,
          request.id,
          enc.detail(
            makeDetail({
              projectId: cfg.crossRepo.servingProject,
              repository: payload.repository,
              number: payload.number ?? cfg.detail.number,
              state: "open",
              observedAt: 100,
            }),
          ),
        );
      }
      if (payload.number !== undefined) incMap(sim.counts.detailByNumber, payload.number);
      const snapshot: PullRequestDetail = {
        ...cfg.detail,
        ...(payload.number !== undefined && cfg.detail.number === 1 && payload.number !== 1
          ? { number: payload.number }
          : {}),
        ...(cfg.incrementObservedAtOnRead
          ? { observedAt: (cfg.detail.observedAt ?? 0) + sim.counts.totalReads }
          : {}),
      };
      if (cfg.gateDetailOnRead !== null && sim.counts.detail === cfg.gateDetailOnRead) {
        const gate = sim.gates.detail;
        yield* Effect.gen(function* () {
          yield* Deferred.succeed(gate.started, undefined);
          yield* Deferred.await(gate.release);
          replyOk(socket, request.id, enc.detail(snapshot));
        }).pipe(Effect.ensuring(Deferred.succeed(gate.settled, undefined)));
        return;
      }
      replyOk(socket, request.id, enc.detail(snapshot));
    });
  });

  onSync(WS_METHODS.pullRequestsPreview, () => {
    recordRead("preview", "preview");
    const preview =
      cfg.crossRepo !== null
        ? makePreview({
            projectId: cfg.crossRepo.servingProject,
            repository: cfg.crossRepo.repository,
            number: 9,
            title: cfg.crossRepo.previewTitle ?? "External OSS PR",
            url: cfg.crossRepo.previewUrl ?? "https://github.example.com/external/oss/pull/9",
          })
        : cfg.incrementObservedAtOnRead
          ? { ...cfg.preview, observedAt: (cfg.preview.observedAt ?? 0) + sim.counts.totalReads }
          : cfg.preview;
    return enc.preview(preview);
  });

  onSync(WS_METHODS.pullRequestsList, (raw) => {
    const payload = (raw ?? {}) as PullRequestListInput;
    recordRead(`list:${payload.state}`);
    if (payload.projectId !== undefined) incMap(sim.counts.listByProject, payload.projectId);
    const empty =
      (cfg.listEmptyForMerged && payload.state === "merged") ||
      (cfg.listEmptyWhenProjectScoped && payload.projectId !== undefined);
    return enc.list({
      entries: empty ? [] : [cfg.listRow],
      viewers: {},
      providers: [],
      errors: [],
      truncated: false,
      nextCursors: {},
    });
  });

  onSync(WS_METHODS.pullRequestsListStats, () => {
    sim.counts.listStats += 1;
    return enc.listStats({ stats: [] });
  });
  onSync(WS_METHODS.pullRequestsActivity, () => {
    sim.counts.activity += 1;
    return enc.activity({
      comments: cfg.comments,
      commentCount: cfg.comments.length,
      commentsTruncated: cfg.commentsTruncated,
      topLevelCommentsTruncated: cfg.topLevelCommentsTruncated,
      reviewThreads: cfg.reviewThreads,
      overviewThreads: cfg.overviewThreads,
      ...(cfg.reviewers === undefined ? {} : { reviewers: cfg.reviewers }),
      commits: [],
      reactions: [],
    });
  });
  onSync(WS_METHODS.pullRequestsLabelCandidates, () => enc.labelCandidates(cfg.labelCandidates));
  onSync(WS_METHODS.pullRequestsReviewerCandidates, () => {
    sim.counts.reviewerCandidates += 1;
    return enc.reviewerCandidates(cfg.reviewerCandidates);
  });
  onSync(WS_METHODS.pullRequestsReportState, (payload) => {
    Queue.offerUnsafe(sim.reportedStates, payload);
    return null;
  });
  onSync(WS_METHODS.pullRequestsLinkedThreads, () => {
    Queue.offerUnsafe(sim.prLinkedReads, undefined);
    return enc.linkedThreads({ threads: [] });
  });
  onSync(WS_METHODS.issuesLinkedThreads, () => {
    Queue.offerUnsafe(sim.issueLinkedReads, undefined);
    return enc.issueLinkedThreads({ threads: [] });
  });

  host.setRpcHandler(WS_METHODS.pullRequestsStack, ({ socket, request, interrupted }) =>
    cfg.hold === "stack"
      ? Deferred.succeed(sim.gates.stackRead.started, undefined).pipe(
          Effect.andThen(Deferred.await(interrupted)),
          Effect.ensuring(Effect.void),
        )
      : Effect.sync(() => {
          sim.counts.stack += 1;
          replyOk(socket, request.id, enc.stack(cfg.stack));
        }),
  );

  host.setRpcHandler(WS_METHODS.pullRequestsChecks, ({ socket, request, interrupted }) => {
    const readIndex = sim.counts.checks++;
    return cfg.hold === "checksAfterFirst" && readIndex > 0
      ? Deferred.await(interrupted).pipe(Effect.ensuring(Effect.void))
      : Effect.sync(() =>
          replyOk(socket, request.id, enc.checks({ state: "open", checks: [], observedAt: 100 })),
        );
  });

  host.setRpcHandler(WS_METHODS.pullRequestsRunAction, ({ socket, request }) =>
    Effect.gen(function* () {
      const payload = request.payload as PullRequestActionInput & {
        readonly expectedAccountId?: string;
      };
      if (cfg.gate === "mutations") yield* waitGate("mutation");
      if (isSymmetric()) {
        const origin = cfg.symmetricOrigin === sim.environmentId;
        if (origin && payload.expectedAccountId !== undefined) {
          return failPr(
            socket,
            request.id,
            new PullRequestOperationError({
              operation: "routeIdentity",
              detail: "Source guard refused.",
            }),
          );
        }
        trace.calls.push(origin ? "source-write" : "alternate-write");
        return replyOk(socket, request.id, null);
      }
      trace.calls.push(`${cfg.traceLabel}:mutation`);
      trace.mutationInputs.push(request.payload);
      trace.mutations.push({
        environment: cfg.traceLabel,
        action: payload.action,
        expectedAccountId: payload.expectedAccountId,
        expectedHeadSha: payload.expectedHeadSha,
      });
      const rule = cfg.failRunActionOnExpectedAccountId;
      if (rule !== null && payload.expectedAccountId === rule.expectedAccountId) {
        return failPr(socket, request.id, rule.error);
      }
      if (cfg.failMutation !== null) return failPr(socket, request.id, cfg.failMutation);
      if (cfg.runActionReply === "summary-reply") {
        const reply = cfg.actionReply;
        cfg.detail = {
          ...cfg.detail,
          state: reply.state,
          isDraft: reply.isDraft ?? cfg.detail.isDraft,
          ...(reply.autoMergeEnabled === undefined
            ? {}
            : { autoMergeEnabled: reply.autoMergeEnabled }),
          updatedAt: reply.updatedAt,
          observedAt: reply.observedAt,
        };
        return replyOk(socket, request.id, enc.summary(reply));
      }
      if (cfg.runActionReply === "update-state-and-push-refresh") {
        const nextState =
          payload.action === "close" ? "closed" : payload.action === "merge" ? "merged" : "open";
        cfg.detail = { ...cfg.detail, state: nextState };
        cfg.summary = { ...cfg.summary, state: nextState };
        cfg.listRow = { ...cfg.listRow, state: nextState };
        sim.multiClientRevision += 1;
        if (sim.refreshStream !== undefined) {
          yield* pushToRecorder(sim.refreshStream, sim.multiClientRevision);
        }
      }
      replyOk(socket, request.id, null);
    }),
  );

  for (const method of [
    WS_METHODS.pullRequestsUpdate,
    WS_METHODS.pullRequestsSetLabels,
    WS_METHODS.pullRequestsRequestReviewers,
    WS_METHODS.pullRequestsSetThreadResolution,
    WS_METHODS.pullRequestsComment,
    WS_METHODS.pullRequestsReplyToThread,
  ] as const) {
    host.setRpcHandler(method, ({ socket, request }) =>
      Effect.gen(function* () {
        if (cfg.gate === "mutations") yield* waitGate("mutation");
        if (cfg.failMutation !== null) return failPr(socket, request.id, cfg.failMutation);
        if (method === WS_METHODS.pullRequestsUpdate) {
          const title = (request.payload as { readonly title?: string }).title;
          if (title !== undefined) {
            cfg.detail = { ...cfg.detail, title };
            cfg.preview = { ...cfg.preview, title };
            cfg.listRow = { ...cfg.listRow, title };
          }
        }
        replyOk(socket, request.id, null);
      }),
    );
  }

  host.setRpcHandler(WS_METHODS.pullRequestsInvalidate, ({ socket, request, interrupted }) =>
    Effect.gen(function* () {
      trace.calls.push(`${cfg.traceLabel}:invalidate`);
      trace.invalidations.push({ environment: cfg.traceLabel, input: request.payload });
      if (cfg.gate === "invalidation") {
        yield* Deferred.succeed(sim.gates.invalidation.started, undefined);
        yield* Deferred.await(interrupted).pipe(Effect.ensuring(Effect.void));
        return;
      }
      replyOk(socket, request.id, null);
    }),
  );
};

const runRoutedOn = <A, E>(
  state: ClientStoryState,
  session: ClientSession,
  environmentId: EnvironmentId,
  effect: Effect.Effect<
    A,
    E,
    EnvironmentRegistry.EnvironmentRegistry | EnvironmentSupervisor.EnvironmentSupervisor
  >,
  omitProfileStore?: boolean,
) => {
  const executed = state.registry().run(
    environmentId,
    effect.pipe(
      Effect.provideService(RpcPermissionGuard, {
        authorize: (id, method, payload) =>
          createCommandPermissions(session.atomRuntime, method).authorize(
            session.registry,
            id,
            payload,
          ),
      }),
    ),
  );
  return omitProfileStore === true
    ? executed.pipe(
        Effect.updateContext((ctx: Context.Context<EnvironmentRegistry.EnvironmentRegistry>) =>
          Context.omit(ConnectionProfileStore.ConnectionProfileStore)(ctx),
        ),
        Effect.provide(state.runtimeContext()),
      )
    : executed.pipe(Effect.provide(state.runtimeContext()));
};

const dispatchRoute = <K extends keyof RoutedInputs>(
  route: ReturnType<typeof createPullRequestRouter>,
  kind: K,
  input: RoutedInputs[K],
) => {
  switch (kind) {
    case "runAction":
      return route(WS_METHODS.pullRequestsRunAction, input as PullRequestActionInput);
    case "summary":
      return route(WS_METHODS.pullRequestsSummary, input as PullRequestRef);
    case "detail":
      return route(WS_METHODS.pullRequestsDetail, input as PullRequestRef);
    case "invalidate":
      return route(WS_METHODS.pullRequestsInvalidate, input as PullRequestInvalidateInput);
  }
};

const runOrFork = <A, E>(
  session: ClientSession,
  effect: Effect.Effect<A, E>,
  options?: {
    readonly fork?: string;
    readonly startImmediately?: boolean;
    readonly allowFailure?: boolean;
  },
) =>
  Effect.gen(function* () {
    if (options?.fork !== undefined) {
      const fiber = yield* Effect.exit(effect).pipe(
        Effect.forkIn(
          session.scope,
          options.startImmediately === undefined
            ? undefined
            : { startImmediately: options.startImmediately },
        ),
      );
      session.inFlight.set(options.fork, fiber);
      return;
    }
    const exit = yield* Effect.exit(effect);
    session.lastResult = exit;
    if (options?.allowFailure !== true && Exit.isFailure(exit)) {
      return yield* Effect.failCause(exit.cause);
    }
  });

type RefAtomKind =
  | "detail"
  | "preview"
  | "previewCard"
  | "activity"
  | "labelCandidates"
  | "reviewerCandidates"
  | "checks"
  | "linkedThreads";

type MountAtomSpec =
  | { readonly kind: RefAtomKind; readonly as: string; readonly input: PullRequestRef }
  | {
      readonly kind: "linkedSummary";
      readonly as: string;
      readonly input: PullRequestRef;
      readonly standaloneRefreshes?: boolean;
    }
  | { readonly kind: "list"; readonly as: string; readonly input: PullRequestListInput }
  | { readonly kind: "listStats"; readonly as: string; readonly input: PullRequestListStatsInput }
  | {
      readonly kind: "stack";
      readonly as: string;
      readonly input: PullRequestRef;
      readonly withRefreshes?: boolean;
    }
  | {
      readonly kind: "issueLinkedThreads";
      readonly as: string;
      readonly input: IssueLinkedThreadsInput;
    }
  | {
      readonly kind: "retainedList";
      readonly as: string;
      readonly fromList?: string;
      readonly input: PullRequestListInput;
    };

const mountSpecEntry = (
  session: ClientSession,
  environmentId: EnvironmentId,
  spec: MountAtomSpec,
): MountedAtomEntry => {
  const { atoms, registry } = session;
  switch (spec.kind) {
    case "linkedSummary": {
      const family = createLinkedPullRequestSummaryAtomFamily(
        session.atomRuntime,
        spec.standaloneRefreshes === true ? undefined : atoms.refreshes,
      );
      return makeMountedEntry(registry, family({ environmentId, input: spec.input }));
    }
    case "stack": {
      const target = { environmentId, input: spec.input };
      const family = createPullRequestStackAtomFamily(
        session.atomRuntime,
        spec.withRefreshes === true ? atoms.refreshes : undefined,
      );
      return makeMountedEntry(registry, family(target), family.answered(target));
    }
    case "issueLinkedThreads":
      return makeMountedEntry(
        registry,
        session.issues.linkedThreads({ environmentId, input: spec.input }),
      );
    case "retainedList": {
      if (spec.fromList !== undefined) {
        const listAtom = requireMounted(session, spec.fromList).atom as Atom.Atom<
          AsyncResult.AsyncResult<PullRequestListResult, unknown>
        >;
        session.held.entries = valueOf(registry, pullRequestHostAnswer(listAtom)).entries;
      }
      return {
        atom: heldPullRequestListEntriesAtom(
          environmentId,
          spec.input,
          session.held.entries,
        ) as unknown as Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>,
        awaitResult: () => Effect.void,
      };
    }
    default: {
      const atom = atoms[spec.kind]({ environmentId, input: spec.input } as never) as Atom.Atom<
        AsyncResult.AsyncResult<unknown, unknown>
      >;
      return makeMountedEntry(registry, atom);
    }
  }
};

const flushRegistry = (registry: AtomRegistry.AtomRegistry) =>
  Effect.callback<void>((resume) => {
    registry.schedulerAsync.makeDispatcher().scheduleTask(() => resume(Effect.void), 0);
  });

const requireRecorder = <Item>(
  recorder: RpcStreamRecorder<Item> | undefined,
  hostRef: HostRef,
  label: string,
): RpcStreamRecorder<Item> => {
  if (recorder === undefined) {
    throw new Error(`Host '${hostRef.environmentId}' has no ${label} stream recorder`);
  }
  return recorder;
};

const expectMapCounts = <K extends string | number>(
  actual: Map<K, number>,
  expected: Readonly<Record<string, number>>,
  parseKey: (k: string) => K,
) => {
  for (const [k, n] of Object.entries(expected)) expect(actual.get(parseKey(k)) ?? 0).toBe(n);
};

export const PullRequests = {
  ORIGIN_HOST,
  LOCAL_HOST,
  LOCAL_ORIGIN_HOST,
  ACTION_REFERENCE,
  ACTION_REPLY,
  makeSummary,
  makeDetail,
  makePreview,
  makeListEntry,
  makeStack,
  turnSignal,

  setupHost(hostRef: HostRef, options: HostSimOptions = {}): StoryStep {
    return doStep(`setup PullRequests handlers on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = storyStore.get(state);
        const host = state.host(hostRef);
        const sim = yield* makeHostSim(
          hostRef.environmentId,
          options.traceLabel ?? hostRef.environmentId,
        );
        applyHostOptions(sim, options);
        if (options.refreshStream === "silent") {
          host.setRpcHandler(WS_METHODS.pullRequestsSubscribeRefreshes, holdUntilInterrupted);
        } else if (options.refreshStream === "hub") {
          sim.refreshStream = yield* recordRpcStream(
            host,
            WS_METHODS.pullRequestsSubscribeRefreshes,
            { encode: enc.refreshSignal },
          );
        }
        if (options.linkedThreadRefreshStream === true) {
          sim.linkedThreadStream = yield* recordRpcStream<number>(
            host,
            WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes,
          );
        }
        installHostHandlers(host, sim, ctx.trace);
        ctx.hosts.set(hostRef.environmentId, sim);
      }),
    );
  },

  configureHost(hostRef: HostRef, patch: HostSimOptions): StoryStep {
    return doStep(`configure host ${hostRef.environmentId}`, (state) => {
      applyHostOptions(requireHostSim(state, hostRef), patch);
    });
  },

  setPermission(hostRef: HostRef, permission: PullRequestRoutingPermission): StoryStep {
    return doStep(`set routing permission ${hostRef.environmentId} -> ${permission}`, (state) =>
      Effect.gen(function* () {
        const entry = requireMap(
          yield* SubscriptionRef.get(state.registry().entries),
          hostRef.environmentId,
          `Environment '${hostRef.environmentId}' not registered`,
        );
        const permissions = yield* PullRequestRoutingPermissions.pipe(
          Effect.provide(state.runtimeContext()),
        );
        yield* permissions.set(entry, permission);
      }),
    );
  },

  registerSshHost(
    hostRef: HostRef,
    options: { readonly profile: SshConnectionProfile; readonly bearerToken: string },
  ): StoryStep {
    return doStep(`register SSH host ${hostRef.environmentId}`, (state) => {
      const host = state.host(hostRef);
      const { profile, bearerToken } = options;
      state.platform.ssh.setPrepareHandler(() =>
        Effect.succeed({
          bearerToken,
          bootstrap: {
            httpBaseUrl: host.httpBaseUrl,
            wsBaseUrl: host.wsBaseUrl,
            pairingToken: null,
            target: profile.target,
          },
        }),
      );
      return state.registry().register(
        new SshConnectionRegistration({
          target: new SshConnectionTarget({
            environmentId: hostRef.environmentId,
            connectionId: profile.connectionId,
            label: profile.label,
          }),
          profile,
          credential: new BearerConnectionCredential({ token: bearerToken }),
        }),
      );
    });
  },

  configureSshProfile(
    profile: SshConnectionProfile,
    mode: "matching" | "changed" | "missing" | "unavailable" | "failed",
  ): StoryStep {
    return doStep(`configure stored SSH profile (${mode})`, (state) => {
      state.storage.profiles.set(profile.connectionId, profile);
      state.storage.beforeProfileGet = undefined;
      if (mode === "changed") {
        state.storage.profiles.set(
          profile.connectionId,
          new SshConnectionProfile({
            ...profile,
            target: { ...profile.target, hostname: "replacement.example.test" },
          }),
        );
      } else if (mode === "missing") {
        state.storage.profiles.delete(profile.connectionId);
      } else if (mode === "failed") {
        state.storage.beforeProfileGet = () =>
          Effect.fail(
            new ConnectionTransientError({
              reason: "remote-unavailable",
              detail: "Profile storage unavailable.",
            }),
          );
      }
    });
  },

  openClient(
    options: {
      readonly name?: string;
      readonly clearCache?: boolean;
      readonly trackHeld?: {
        readonly listInput: PullRequestListInput;
        readonly initialEntries?: ReadonlyArray<PullRequestListEntry>;
        readonly initialTitle?: string;
      };
      readonly awaitCapability?: readonly [HostRef, "linkedThreadRefreshes"];
    } = {},
  ): StoryStep {
    const clientName = options.name ?? "default";
    return doStep(`open PullRequests client '${clientName}'`, (state) =>
      Effect.gen(function* () {
        const ctx = storyStore.get(state);
        yield* closeClientSession(ctx.clients, clientName);
        if (options.clearCache === true) state.storage.queryCache.clear();

        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => closeClientSession(ctx.clients, clientName, scope));
        const session = yield* makeClientSession(state, scope, options.trackHeld);
        ctx.clients.set(clientName, session);

        if (options.awaitCapability !== undefined) {
          const [hostRef, capability] = options.awaitCapability;
          const configAtom = session.sessions.initialConfigValueAtom(hostRef.environmentId);
          yield* Scope.addFinalizer(scope, Effect.sync(session.registry.mount(configAtom)));
          yield* awaitAtom(
            session.registry,
            configAtom,
            (config) => config?.environment.capabilities[capability] === true,
          );
        }
      }),
    );
  },

  closeClient(name = "default"): StoryStep {
    return doStep(`close PullRequests client '${name}'`, (state) =>
      closeClientSession(storyStore.get(state).clients, name),
    );
  },

  mount(
    hostRef: HostRef,
    specs: ReadonlyArray<MountAtomSpec>,
    options: {
      readonly client?: string;
      readonly load?: "execute" | "getResult" | "getResultSuspend" | "none";
    } = {},
  ): StoryStep {
    const loadMode = options.load ?? "execute";
    return doStep(
      `mount ${specs.map((spec) => spec.as).join(", ")} on ${hostRef.environmentId}`,
      (state) =>
        Effect.gen(function* () {
          const session = requireClient(state, options.client);
          for (const spec of specs) {
            const entry = mountSpecEntry(session, hostRef.environmentId, spec);
            const unmount = session.registry.mount(entry.atom);
            session.mounted.set(spec.as, { ...entry, unmount });
            yield* Scope.addFinalizer(session.scope, Effect.sync(unmount));
            if (spec.kind === "retainedList" || loadMode === "none") continue;
            if (loadMode === "execute") {
              yield* Effect.promise(() => executeAtomQuery(session.registry, entry.atom));
            } else {
              yield* entry.awaitResult(loadMode === "getResultSuspend" ? true : undefined);
            }
          }
        }),
    );
  },

  /** The reader leaves, as a closed view does; the registry keeps what its idle TTLs hold. */
  unmount(name: string, options: { readonly client?: string } = {}): StoryStep {
    return doStep(`unmount ${name}`, (state) =>
      Effect.sync(() => requireMounted(requireClient(state, options.client), name).unmount?.()),
    );
  },

  refreshAtom(
    name: string,
    options?: { readonly client?: string; readonly execute?: boolean },
  ): StoryStep {
    return doStep(`refresh atom '${name}'`, (state) => {
      const session = requireClient(state, options?.client);
      const entry = requireMounted(session, name);
      if (options?.execute === true) {
        return Effect.promise(() =>
          executeAtomQuery(session.registry, entry.atom, { refresh: true }),
        ).pipe(Effect.asVoid);
      }
      session.registry.refresh(entry.atom);
    });
  },

  awaitAtom(
    name: string,
    mode: "settled" | "result" | "resultSuspend" | ((value: unknown) => boolean),
    options?: { readonly client?: string },
  ): StoryStep {
    return doStep(`await atom '${name}'`, (state) => {
      const session = requireClient(state, options?.client);
      const entry = requireMounted(session, name);
      if (mode === "settled")
        return awaitAtomSettled(session.registry, entry.atom).pipe(Effect.asVoid);
      if (mode === "result" || mode === "resultSuspend") {
        return entry.awaitResult(mode === "resultSuspend" ? true : undefined);
      }
      return awaitAtomSuccess(session.registry, entry.atom, mode).pipe(Effect.asVoid);
    });
  },

  route<K extends keyof RoutedInputs>(
    hostRef: HostRef,
    kind: K,
    input: RoutedInputs[K],
    options?: {
      readonly router?: string;
      readonly omitProfileStore?: boolean;
      readonly allowFailure?: boolean;
      readonly fork?: string;
      readonly client?: string;
    },
  ): StoryStep {
    return doStep(`route ${kind} on ${hostRef.environmentId}`, (state) => {
      const session = requireClient(state, options?.client);
      const routerName = options?.router;
      let router =
        routerName === undefined ? createPullRequestRouter() : session.routers.get(routerName);
      if (router === undefined) {
        router = createPullRequestRouter();
        session.routers.set(routerName!, router);
      }
      return runOrFork(
        session,
        runRoutedOn(
          state,
          session,
          hostRef.environmentId,
          dispatchRoute(router, kind, input),
          options?.omitProfileStore,
        ),
        options,
      );
    });
  },

  mutate<K extends keyof MutationInputs>(
    hostRef: HostRef,
    kind: K,
    input: MutationInputs[K],
    options?: {
      readonly fork?: string;
      readonly startImmediately?: boolean;
      readonly allowFailure?: boolean;
      readonly client?: string;
    },
  ): StoryStep {
    return doStep(`PR ${kind} on ${hostRef.environmentId}`, (state) => {
      const session = requireClient(state, options?.client);
      const command = session.atoms[kind] as AtomCommand<
        { readonly environmentId: EnvironmentId; readonly input: MutationInputs[K] },
        unknown,
        PullRequestOperationError
      >;
      return runOrFork(
        session,
        command.run(session.registry, { environmentId: hostRef.environmentId, input }),
        options,
      );
    });
  },

  /** What a view that loaded the thread's later pages itself shows. */
  expectPagedThread(
    hostRef: HostRef,
    input: PullRequestRef,
    threadId: string,
    loaded: ReadonlyArray<PullRequestThreadComment>,
    expected: ReadonlyArray<Record<string, unknown>>,
  ): StoryStep {
    return expectStep(`paged thread ${threadId} on ${hostRef.environmentId}`, (state) => {
      const target = { environmentId: hostRef.environmentId, input };
      const replies = requireClient(state).registry.get(pullRequestPagedReplies(target, threadId));
      expect(withPagedReplies(loaded, replies)).toMatchObject(expected);
    });
  },

  joinFork(
    forkNames: string | ReadonlyArray<string>,
    options?: { readonly client?: string },
  ): StoryStep {
    const names = typeof forkNames === "string" ? [forkNames] : forkNames;
    return doStep(`join fork(s) ${names.join(", ")}`, (state) =>
      Effect.gen(function* () {
        const session = requireClient(state, options?.client);
        const fibers = names.map((name) => takeFork(session, name));
        if (typeof forkNames === "string") session.lastResult = yield* Fiber.join(fibers[0]!);
        else session.lastForkOutcomes = (yield* Fiber.joinAll(fibers)).map((r) => r._tag);
      }),
    );
  },

  interruptFork(forkName: string, options?: { readonly client?: string }): StoryStep {
    return doStep(`interrupt fork '${forkName}'`, (state) =>
      Fiber.interrupt(takeFork(requireClient(state, options?.client), forkName)),
    );
  },

  awaitHostGate(hostRef: HostRef, gate: HostGateName): StoryStep {
    return doStep(`await gate '${gate}' on ${hostRef.environmentId}`, (state) =>
      Deferred.await(requireHostSim(state, hostRef).gates[gate].started),
    );
  },

  releaseHostGate(hostRef: HostRef, gate: "probe" | "detail" | "mutation"): StoryStep {
    return doStep(`release gate '${gate}' on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const g = requireHostSim(state, hostRef).gates[gate];
        yield* Deferred.succeed(g.release, undefined);
        if (gate === "detail") yield* Deferred.await(g.settled);
      }),
    );
  },

  awaitStreamSubscription(
    hostRef: HostRef,
    stream: "refresh" | "linkedThread",
    minCount = 1,
  ): StoryStep {
    return doStep(
      `await ${stream} subscription #${minCount} on ${hostRef.environmentId}`,
      (state) => {
        const sim = requireHostSim(state, hostRef);
        return stream === "refresh"
          ? awaitSubCount(requireRecorder(sim.refreshStream, hostRef, "refresh"), minCount)
          : awaitSubCount(
              requireRecorder(sim.linkedThreadStream, hostRef, "linked-thread"),
              minCount,
            );
      },
    );
  },

  pushStream(
    hostRef: HostRef,
    stream: "refresh" | "linkedThread",
    item: PullRequestRefreshSignalType,
  ): StoryStep {
    return doStep(`push ${stream} stream item on ${hostRef.environmentId}`, (state) => {
      const sim = requireHostSim(state, hostRef);
      return stream === "refresh"
        ? pushToRecorder(requireRecorder(sim.refreshStream, hostRef, "refresh"), item)
        : pushToRecorder(
            requireRecorder(sim.linkedThreadStream, hostRef, "linked-thread"),
            item as number,
          );
    });
  },

  publishRefresh(
    hostRef: HostRef,
    signal: PullRequestRefreshSignalType,
    expectedRevision: number,
    mountedNames: ReadonlyArray<string>,
    options?: { readonly client?: string },
  ): StoryStep {
    return doStep(
      `publish refresh revision ${expectedRevision} on ${hostRef.environmentId}`,
      (state) =>
        Effect.gen(function* () {
          const sim = requireHostSim(state, hostRef);
          const session = requireClient(state, options?.client);
          yield* pushToRecorder(requireRecorder(sim.refreshStream, hostRef, "refresh"), signal);
          yield* awaitAtom(
            session.registry,
            session.atoms.refreshes({ environmentId: hostRef.environmentId, input: {} }),
            (result) => AsyncResult.isSuccess(result) && result.value >= expectedRevision,
          );
          yield* flushRegistry(session.registry);
          for (const name of mountedNames) {
            yield* awaitAtomSettled(session.registry, requireMounted(session, name).atom);
          }
        }),
    );
  },

  takeLinkedThreadReads(hostRef: HostRef, which: "pr" | "issue" | "both"): StoryStep {
    return doStep(`await linked-thread reads (${which}) on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const sim = requireHostSim(state, hostRef);
        if (which === "pr" || which === "both") yield* Queue.take(sim.prLinkedReads);
        if (which === "issue" || which === "both") yield* Queue.take(sim.issueLinkedReads);
      }),
    );
  },

  useFakeTimers(options: { readonly withDate?: boolean } = {}): StoryStep {
    return doStep("enable fake polling timers", () => useFakePollingTimers(options.withDate));
  },

  advanceFakeTimers(ms: number): StoryStep {
    return doStep(`advance fake timers by ${ms}ms`, () =>
      Effect.sync(() => void vi.advanceTimersByTime(ms)).pipe(Effect.andThen(Effect.yieldNow)),
    );
  },

  resetTraces(): StoryStep {
    return doStep("reset PullRequests traces and read counts", (state) => {
      const ctx = storyStore.get(state);
      Object.assign(ctx.trace, makeEmptyTrace());
      for (const sim of ctx.hosts.values()) {
        sim.readLog.length = 0;
        sim.counts = makeHostCounts();
        sim.refreshSubOffset = sim.refreshStream?.all.length ?? 0;
      }
    });
  },

  expectLastResult(
    expected:
      | "success"
      | "failure"
      | { readonly successMatch: Record<string, unknown> }
      | { readonly successEqual: unknown }
      | { readonly failureEqual: unknown }
      | { readonly failureTag: string }
      | { readonly forkOutcomes: ReadonlyArray<"Success" | "Failure"> },
    options?: { readonly client?: string },
  ): StoryStep {
    return expectStep("last PullRequests operation result", (state) => {
      const session = requireClient(state, options?.client);
      if (typeof expected === "object" && "forkOutcomes" in expected) {
        expect(session.lastForkOutcomes).toEqual(expected.forkOutcomes);
        return;
      }
      const exit = session.lastResult;
      if (exit === undefined) throw new Error("No recorded PullRequests operation result");
      if (expected === "success" || expected === "failure") {
        expect(exit._tag).toBe(expected === "success" ? "Success" : "Failure");
      } else if ("successMatch" in expected) {
        expect(exit._tag).toBe("Success");
        if (Exit.isSuccess(exit)) expect(exit.value).toMatchObject(expected.successMatch);
      } else if ("successEqual" in expected) {
        expect(exit).toMatchObject({ _tag: "Success", value: expected.successEqual });
      } else if ("failureEqual" in expected) {
        expect(exit._tag).toBe("Failure");
        expect(extractFailure(exit)).toEqual(expected.failureEqual);
      } else {
        expect(exit._tag).toBe("Failure");
        expect((extractFailure(exit) as { readonly _tag?: string } | undefined)?._tag).toBe(
          expected.failureTag,
        );
      }
    });
  },

  expectTrace(checks: {
    readonly calls?: ReadonlyArray<string>;
    readonly nonInvalidationCalls?: ReadonlyArray<string>;
    readonly mutationCalls?: ReadonlyArray<string>;
    readonly includesCall?: string;
    readonly localIdentityInputs?: ReadonlyArray<unknown>;
    readonly mutationInputs?: ReadonlyArray<unknown>;
    readonly summaryAllowStale?: ReadonlyArray<boolean | undefined>;
    readonly alternateContacted?: number;
    readonly probeCount?: number;
    readonly identityCountFor?: readonly [string, number];
    readonly mutations?: ReadonlyArray<{
      readonly environment: string;
      readonly expectedAccountId: string | undefined;
    }>;
    readonly actionNames?: ReadonlyArray<string>;
    readonly pinnedHeadShas?: ReadonlyArray<string | undefined>;
    readonly invalidationsContaining?: ReadonlyArray<unknown>;
    readonly hostReceivedAuthSession?: HostRef;
  }): StoryStep {
    return expectStep("PullRequests routing and mutation trace", (state) => {
      const { trace } = storyStore.get(state);
      for (const key of [
        "calls",
        "localIdentityInputs",
        "mutationInputs",
        "summaryAllowStale",
        "alternateContacted",
        "probeCount",
      ] as const) {
        if (checks[key] !== undefined) expect(trace[key]).toEqual(checks[key]);
      }
      if (checks.nonInvalidationCalls !== undefined) {
        expect(trace.calls.filter((c) => !c.endsWith(":invalidate"))).toEqual(
          checks.nonInvalidationCalls,
        );
      }
      if (checks.mutationCalls !== undefined) {
        expect(trace.calls.filter((c) => c.endsWith(":mutation"))).toEqual(checks.mutationCalls);
      }
      if (checks.includesCall !== undefined) expect(trace.calls).toContain(checks.includesCall);
      if (checks.identityCountFor !== undefined) {
        const [label, count] = checks.identityCountFor;
        expect(trace.identities.filter((env) => env === label)).toHaveLength(count);
      }
      if (checks.mutations !== undefined) {
        expect(
          trace.mutations.map(({ environment, expectedAccountId }) => ({
            environment,
            expectedAccountId,
          })),
        ).toEqual(checks.mutations);
      }
      if (checks.actionNames !== undefined) {
        expect(trace.mutations.map((m) => m.action)).toEqual(checks.actionNames);
      }
      if (checks.pinnedHeadShas !== undefined) {
        expect(
          trace.mutations.filter((m) => m.action === "merge").map((m) => m.expectedHeadSha),
        ).toEqual(checks.pinnedHeadShas);
      }
      if (checks.invalidationsContaining !== undefined) {
        expect(trace.invalidations).toEqual(
          expect.arrayContaining([...checks.invalidationsContaining]),
        );
      }
      if (checks.hostReceivedAuthSession !== undefined) {
        expect(
          state
            .host(checks.hostReceivedAuthSession)
            .httpRequests.some((req) => req.pathname === "/api/auth/session"),
        ).toBe(true);
      }
    });
  },

  expectHostStats(
    hostRef: HostRef,
    checks: Partial<Record<ScalarCountKey, number>> & {
      readonly readLog?: ReadonlyArray<string>;
      readonly detailByNumber?: Readonly<Record<number, number>>;
      readonly listByProject?: Readonly<Record<string, number>>;
      readonly refreshSubscriptions?: number;
      readonly refreshSubscribedInputs?: ReadonlyArray<unknown>;
      readonly linkedThreadSubscriptions?: number;
      readonly pendingLinkedReads?: number;
      readonly reportedState?: unknown;
      readonly unsupportedReason?: boolean;
    },
  ): StoryStep {
    return expectStep(`host ${hostRef.environmentId} stats`, (state) =>
      Effect.gen(function* () {
        const sim = requireHostSim(state, hostRef);
        for (const key of SCALAR_COUNT_KEYS) {
          if (checks[key] !== undefined) expect(sim.counts[key]).toBe(checks[key]);
        }
        if (checks.readLog !== undefined) expect(sim.readLog).toEqual(checks.readLog);
        if (checks.detailByNumber !== undefined) {
          expectMapCounts(sim.counts.detailByNumber, checks.detailByNumber, Number);
        }
        if (checks.listByProject !== undefined) {
          expectMapCounts(sim.counts.listByProject, checks.listByProject, (k) => k);
        }
        if (checks.refreshSubscriptions !== undefined) {
          expect(sim.refreshStream?.all.length).toBe(checks.refreshSubscriptions);
        }
        if (checks.refreshSubscribedInputs !== undefined) {
          expect(
            sim.refreshStream?.all.slice(sim.refreshSubOffset).map((sub) => sub.input),
          ).toEqual(checks.refreshSubscribedInputs);
        }
        if (checks.linkedThreadSubscriptions !== undefined) {
          expect(sim.linkedThreadStream?.all.length).toBe(checks.linkedThreadSubscriptions);
        }
        if (checks.pendingLinkedReads !== undefined) {
          expect(yield* Queue.size(sim.prLinkedReads)).toBe(checks.pendingLinkedReads);
          expect(yield* Queue.size(sim.issueLinkedReads)).toBe(checks.pendingLinkedReads);
        }
        if (checks.reportedState !== undefined) {
          expect(yield* Queue.take(sim.reportedStates)).toEqual(checks.reportedState);
        }
        if (checks.unsupportedReason === true) {
          const entries = yield* SubscriptionRef.get(state.registry().entries);
          expect(entries.get(hostRef.environmentId)?.unsupportedReason).toBeDefined();
        }
      }),
    );
  },

  expectAtom(
    nameOrNames: string | ReadonlyArray<string>,
    expected: Record<string, unknown>,
    options?: {
      readonly client?: string;
      readonly raw?: boolean;
      readonly absentProperties?: ReadonlyArray<string>;
      readonly stackAnswered?: boolean;
    },
  ): StoryStep {
    const names = typeof nameOrNames === "string" ? [nameOrNames] : nameOrNames;
    return expectStep(`atom(s) [${names.join(", ")}] match expected state`, (state) => {
      const session = requireClient(state, options?.client);
      for (const name of names) {
        const entry = requireMounted(session, name);
        if (options?.raw === true) {
          expect(session.registry.get(entry.atom)).toMatchObject(expected);
        } else if (Object.keys(expected).length > 0) {
          expect(valueOf(session.registry, entry.atom)).toMatchObject(expected);
        }
        if (options?.absentProperties !== undefined) {
          const value = valueOf(session.registry, entry.atom);
          for (const prop of options.absentProperties) expect(value).not.toHaveProperty(prop);
        }
        if (options?.stackAnswered !== undefined) {
          if (entry.answeredAtom === undefined) throw new Error(`'${name}' is not a stack atom`);
          expect(session.registry.get(entry.answeredAtom)).toBe(options.stackAnswered);
        }
      }
    });
  },

  expectEntries(
    name: string,
    expected: ReadonlyArray<Record<string, unknown>> | { readonly length: number },
    options?: { readonly client?: string },
  ): StoryStep {
    return expectStep(`entries for '${name}'`, (state) => {
      const session = requireClient(state, options?.client);
      const value = valueOf(session.registry, requireMounted(session, name).atom);
      const entries = Array.isArray(value)
        ? (value as ReadonlyArray<PullRequestListEntry>)
        : (value as PullRequestListResult).entries;
      if ("length" in expected && !Array.isArray(expected))
        expect(entries).toHaveLength(expected.length);
      else if (expected.length === 0) expect(entries).toEqual([]);
      else expect(entries).toMatchObject(expected);
    });
  },

  expectClientState(
    checks: {
      readonly actionReplies?: ReadonlyArray<{
        readonly target: unknown;
        readonly reply: PullRequestSummary;
      }>;
      readonly listAnswersContain?: Record<string, unknown>;
      readonly observedTitle?: string;
      readonly heldEntries?: ReadonlyArray<Record<string, unknown>>;
      readonly heldHostAnswerEntries?: {
        readonly list: string;
        readonly host: HostRef;
        readonly listInput: PullRequestListInput;
        readonly reference: PullRequestRef;
        readonly expected: ReadonlyArray<Record<string, unknown>>;
      };
      readonly summaryPendingEditTitle?: {
        readonly host: HostRef;
        readonly reference: PullRequestRef;
        readonly expected: string;
      };
      readonly queryCacheEntry?: {
        readonly host: HostRef;
        readonly keyPrefix: string;
        readonly input: unknown;
        readonly match: Record<string, unknown>;
      };
      readonly queryCacheExcludes?: string;
    },
    options?: { readonly client?: string },
  ): StoryStep {
    return expectStep("PullRequests client session state", (state) => {
      const session = requireClient(state, options?.client);
      if (checks.actionReplies !== undefined)
        expect(session.actionReplies).toEqual(checks.actionReplies);
      if (checks.listAnswersContain !== undefined) {
        expect(session.listAnswers).toContainEqual([
          expect.objectContaining(checks.listAnswersContain),
        ]);
      }
      if (checks.observedTitle !== undefined)
        expect(session.held.observedTitle).toBe(checks.observedTitle);
      if (checks.heldEntries !== undefined)
        expect(session.held.entries).toMatchObject(checks.heldEntries);
      if (checks.heldHostAnswerEntries !== undefined) {
        const { list, host, listInput, reference, expected } = checks.heldHostAnswerEntries;
        const listAtom = requireMounted(session, list).atom as Atom.Atom<
          AsyncResult.AsyncResult<PullRequestListResult, unknown>
        >;
        const held = valueOf(session.registry, pullRequestHostAnswer(listAtom)).entries;
        const shown = editHeldPullRequestListEntries(listInput, held, () =>
          session.registry.get(pullRequestPendingEditsFor(host.environmentId, reference)),
        );
        if (expected.length === 0) expect(shown).toEqual([]);
        else expect(shown).toMatchObject(expected);
      }
      if (checks.summaryPendingEditTitle !== undefined) {
        const { host, reference, expected } = checks.summaryPendingEditTitle;
        const edited = applyPullRequestSummaryEdits(
          reference,
          { ...ACTION_REPLY, title: session.held.observedTitle },
          session.registry.get(pullRequestPendingEditsAtom(host.environmentId)),
        );
        expect(edited?.title).toBe(expected);
      }
      if (checks.queryCacheEntry !== undefined) {
        const { host, keyPrefix, input, match } = checks.queryCacheEntry;
        const raw = state.storage.queryCache.get(
          `${host.environmentId}::${queryPersistenceKey(keyPrefix, input)}`,
        );
        expect(decodeJsonUnknown(raw ?? "null")).toMatchObject(match);
      }
      if (checks.queryCacheExcludes !== undefined) {
        expect(
          [...state.storage.queryCache.values()].some((p) =>
            p.includes(checks.queryCacheExcludes!),
          ),
        ).toBe(false);
      }
    });
  },
};
