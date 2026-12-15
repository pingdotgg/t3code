import {
  IssueLinkedThreadsResult,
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
  type PullRequestInvalidateInput,
  type PullRequestListEntry,
  type PullRequestListInput,
  type PullRequestListStatsInput,
  type PullRequestRef,
  type PullRequestRefreshSignal as PullRequestRefreshSignalType,
  type PullRequestUpdateInput,
} from "@t3tools/contracts";
import { expect } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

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
  pullRequestPendingEditsAtom,
  pullRequestPendingEditsFor,
  type PullRequestAnswerHandlers,
} from "../../src/state/pullRequests.ts";
import { createPullRequestRouter } from "../../src/state/pullRequestRouting.ts";
import { executeAtomQuery, queryPersistenceKey } from "../../src/state/runtime.ts";
import { createEnvironmentSessionAtoms } from "../../src/state/session.ts";
import { FakeWebSocket, type FakeHost, type HostRpcHandler } from "../FakeHost.ts";
import { Host, doStep, expectStep } from "./Actors.ts";
import {
  ClientStoryStepError,
  atomRegistry,
  awaitAtom,
  awaitAtomSettled,
  awaitAtomSuccess,
  type ClientStoryState,
  type HostRef,
  type StoryRuntimeServices,
  type StoryStep,
} from "./Runner.ts";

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
  host: ACTION_REFERENCE.host ?? "github.example.com",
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

const holdUntilInterrupted: HostRpcHandler = ({ interrupted }) =>
  Deferred.await(interrupted).pipe(Effect.ensuring(Effect.void));

const valueOf = <A>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, unknown>>,
): A => Option.getOrThrow(AsyncResult.value(registry.get(atom)));

const extractFailure = (exit: Exit.Exit<unknown, unknown>): unknown => {
  if (!Exit.isFailure(exit)) return undefined;
  const reason = exit.cause.reasons[0];
  if (reason?._tag === "Fail") return reason.error;
  if (reason?._tag === "Die") return reason.defect;
  return exit.cause;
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

interface CrossRepoConfig {
  readonly repository: string;
  readonly servingProject: ProjectId;
  readonly previewTitle?: string;
  readonly previewUrl?: string;
}

interface HostSimOptions {
  readonly traceLabel?: string;
  readonly role?: "origin" | "alternate" | "symmetric";
  readonly routingResult?: Partial<PullRequestRoutingResult>;
  readonly routingIdentity?: Partial<PullRequestRoutingIdentityResult>;
  readonly summary?: PullRequestSummary;
  readonly detail?: PullRequestDetail;
  readonly patchDetail?: Partial<PullRequestDetail>;
  readonly preview?: PullRequestPreview;
  readonly listRow?: PullRequestListEntry;
  readonly activity?: PullRequestActivity;
  readonly stack?: PullRequestStack | null;
  readonly labelCandidates?: PullRequestLabelCandidateList;
  readonly checks?: PullRequestChecks | null;
  readonly unsupportedRouting?: boolean;
  readonly failSummary?: PullRequestOperationError | null;
  readonly failRunAction?: PullRequestOperationError | null;
  readonly failRunActionOnExpectedAccountId?: {
    readonly expectedAccountId?: string;
    readonly anyExpected?: boolean;
    readonly error: PullRequestOperationError;
  } | null;
  readonly failUpdate?: PullRequestOperationError | null;
  readonly failSetLabels?: PullRequestOperationError | null;
  readonly runActionReply?:
    | "null"
    | "summary-reply"
    | "update-detail-merged"
    | "update-state-and-push-refresh";
  readonly actionReply?: PullRequestSummary;
  readonly updateMutatesFixtures?: boolean;
  readonly gateRouting?: boolean;
  readonly gateRoutingIdentity?: boolean;
  readonly stallInvalidation?: boolean;
  readonly gateDetailOnRead?: number | null;
  readonly gateMutations?: boolean;
  readonly holdDetail?: boolean;
  readonly holdSummary?: boolean;
  readonly holdChecksAfterFirst?: boolean;
  readonly holdStack?: boolean;
  readonly incrementObservedAtOnRead?: boolean;
  readonly listEmptyForMerged?: boolean;
  readonly listEmptyWhenProjectScoped?: boolean;
  readonly crossRepo?: CrossRepoConfig | null;
  readonly refreshStream?: "none" | "silent" | "hub";
  readonly linkedThreadRefreshStream?: boolean;
  readonly recordReportState?: boolean;
  readonly symmetricOrigin?: EnvironmentId | null;
}

interface HostReadCounts {
  totalReads: number;
  detail: number;
  detailByNumber: Map<number, number>;
  crossDetail: number;
  activity: number;
  listByProject: Map<string, number>;
  listStats: number;
  stack: number;
  preview: number;
  summary: number;
  checks: number;
}

interface HostSim {
  readonly environmentId: EnvironmentId;
  traceLabel: string;
  role: "origin" | "alternate" | "symmetric";
  routingResult: PullRequestRoutingResult;
  routingIdentity: PullRequestRoutingIdentityResult;
  summary: PullRequestSummary;
  detail: PullRequestDetail;
  preview: PullRequestPreview;
  listRow: PullRequestListEntry;
  activity: PullRequestActivity;
  stack: PullRequestStack | null;
  labelCandidates: PullRequestLabelCandidateList;
  checks: PullRequestChecks | null;
  unsupportedRouting: boolean;
  failSummary: PullRequestOperationError | null;
  failRunAction: PullRequestOperationError | null;
  failRunActionOnExpectedAccountId: {
    readonly expectedAccountId?: string;
    readonly anyExpected?: boolean;
    readonly error: PullRequestOperationError;
  } | null;
  failUpdate: PullRequestOperationError | null;
  failSetLabels: PullRequestOperationError | null;
  runActionReply:
    | "null"
    | "summary-reply"
    | "update-detail-merged"
    | "update-state-and-push-refresh";
  actionReply: PullRequestSummary;
  updateMutatesFixtures: boolean;
  gateRouting: boolean;
  gateRoutingIdentity: boolean;
  stallInvalidation: boolean;
  gateDetailOnRead: number | null;
  gateMutations: boolean;
  holdDetail: boolean;
  holdSummary: boolean;
  holdChecksAfterFirst: boolean;
  holdStack: boolean;
  incrementObservedAtOnRead: boolean;
  listEmptyForMerged: boolean;
  listEmptyWhenProjectScoped: boolean;
  crossRepo: CrossRepoConfig | null;
  recordReportState: boolean;
  symmetricOrigin: EnvironmentId | null;
  multiClientRevision: number;
  refreshHub: StreamHub<PullRequestRefreshSignalType> | undefined;
  linkedThreadHub: StreamHub<number> | undefined;
  rememberedRefreshSubs: number;
  readonly readLog: Array<string>;
  readonly counts: HostReadCounts;
  readonly reportedStates: Queue.Queue<unknown>;
  readonly prLinkedReads: Queue.Queue<void>;
  readonly issueLinkedReads: Queue.Queue<void>;
  probeStarted: Deferred.Deferred<void>;
  probeRelease: Deferred.Deferred<void>;
  secondOriginProbeDone: Deferred.Deferred<void>;
  invalidationStalled: Deferred.Deferred<void>;
  detailStalledStarted: Deferred.Deferred<void>;
  detailStalledRelease: Deferred.Deferred<void>;
  detailStalledSettled: Deferred.Deferred<void>;
  mutationSent: Deferred.Deferred<void>;
  mutationRelease: Deferred.Deferred<void>;
  stackReadSent: Deferred.Deferred<void>;
}

type StoryAtomRuntime = Atom.AtomRuntime<StoryRuntimeServices, never>;
type PullRequestAtoms = ReturnType<
  typeof createPullRequestEnvironmentAtoms<StoryRuntimeServices, never>
>;
type IssueAtoms = ReturnType<typeof createIssueEnvironmentAtoms<StoryRuntimeServices, never>>;
type SessionAtoms = ReturnType<typeof createEnvironmentSessionAtoms<StoryRuntimeServices, never>>;
type RunActionInput = Parameters<PullRequestAtoms["runAction"]["run"]>[1]["input"];
type SetLabelsInput = Parameters<PullRequestAtoms["setLabels"]["run"]>[1]["input"];
type IssueLinkedThreadsInput = Parameters<IssueAtoms["linkedThreads"]>[0]["input"];

interface MountedAtomEntry {
  readonly atom: Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>;
  readonly awaitResult: (suspendOnWaiting?: boolean) => Effect.Effect<void, ClientStoryStepError>;
  readonly answeredAtom?: Atom.Atom<boolean>;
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

interface ClientSession {
  readonly scope: Scope.Closeable;
  readonly atomRuntime: StoryAtomRuntime;
  readonly atoms: PullRequestAtoms;
  readonly issues: IssueAtoms;
  readonly sessions: SessionAtoms;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly mounted: Map<string, MountedAtomEntry>;
  readonly routers: Map<string, ReturnType<typeof createPullRequestRouter>>;
  readonly inFlight: Map<string, Fiber.Fiber<Exit.Exit<unknown, unknown>, never>>;
  readonly watchedLatches: Map<string, Latch.Latch>;
  readonly actionReplies: Array<{ readonly target: unknown; readonly reply: PullRequestSummary }>;
  readonly listAnswers: Array<ReadonlyArray<PullRequestListEntry>>;
  observedTitle: string;
  heldEntries: ReadonlyArray<PullRequestListEntry>;
  lastResult: Exit.Exit<unknown, unknown> | undefined;
  lastForkOutcomes: ReadonlyArray<"Success" | "Failure">;
}

interface StoryTrace {
  readonly calls: Array<string>;
  readonly mutationInputs: Array<unknown>;
  readonly localIdentityInputs: Array<unknown>;
  readonly summaryAllowStale: Array<boolean | undefined>;
  readonly identities: Array<string>;
  readonly mutations: Array<{
    readonly environment: string;
    readonly action: string;
    readonly expectedAccountId: string | undefined;
    readonly expectedHeadSha: string | undefined;
  }>;
  readonly invalidations: Array<{ readonly environment: string; readonly input: unknown }>;
  alternateContacted: number;
  probeCount: number;
  originProbeCount: number;
}

interface PullRequestsStoryContext {
  readonly hosts: Map<EnvironmentId, HostSim>;
  readonly clients: Map<string, ClientSession>;
  readonly trace: StoryTrace;
}

const storyContexts = new WeakMap<ClientStoryState, PullRequestsStoryContext>();

const getContext = (state: ClientStoryState): PullRequestsStoryContext => {
  let ctx = storyContexts.get(state);
  if (ctx === undefined) {
    ctx = {
      hosts: new Map(),
      clients: new Map(),
      trace: {
        calls: [],
        mutationInputs: [],
        localIdentityInputs: [],
        summaryAllowStale: [],
        identities: [],
        mutations: [],
        invalidations: [],
        alternateContacted: 0,
        probeCount: 0,
        originProbeCount: 0,
      },
    };
    storyContexts.set(state, ctx);
  }
  return ctx;
};

const requireHostSim = (state: ClientStoryState, hostRef: HostRef): HostSim => {
  const sim = getContext(state).hosts.get(hostRef.environmentId);
  if (sim === undefined) {
    throw new Error(
      `Host '${hostRef.environmentId}' has not been set up via PullRequests.setupHost`,
    );
  }
  return sim;
};

const requireClient = (state: ClientStoryState, name = "default"): ClientSession => {
  const session = getContext(state).clients.get(name);
  if (session === undefined) {
    throw new Error(`PullRequests client '${name}' is not open. Call PullRequests.openClient().`);
  }
  return session;
};

const requireMounted = (session: ClientSession, name: string): MountedAtomEntry => {
  const entry = session.mounted.get(name);
  if (entry === undefined) {
    throw new Error(`No mounted PullRequests atom named '${name}'`);
  }
  return entry;
};

const resetHostReadCounts = (sim: HostSim) => {
  sim.readLog.length = 0;
  sim.counts.totalReads = 0;
  sim.counts.detail = 0;
  sim.counts.detailByNumber.clear();
  sim.counts.crossDetail = 0;
  sim.counts.activity = 0;
  sim.counts.listByProject.clear();
  sim.counts.listStats = 0;
  sim.counts.stack = 0;
  sim.counts.preview = 0;
  sim.counts.summary = 0;
  sim.counts.checks = 0;
};

const applyHostOptions = (sim: HostSim, patch: HostSimOptions) => {
  if (patch.traceLabel !== undefined) sim.traceLabel = patch.traceLabel;
  if (patch.role !== undefined) sim.role = patch.role;
  if (patch.routingResult !== undefined) {
    sim.routingResult = { ...sim.routingResult, ...patch.routingResult };
  }
  if (patch.routingIdentity !== undefined) {
    sim.routingIdentity = { ...sim.routingIdentity, ...patch.routingIdentity };
  }
  if (patch.summary !== undefined) sim.summary = patch.summary;
  if (patch.detail !== undefined) sim.detail = patch.detail;
  if (patch.patchDetail !== undefined) {
    sim.detail = { ...sim.detail, ...patch.patchDetail };
  }
  if (patch.preview !== undefined) sim.preview = patch.preview;
  if (patch.listRow !== undefined) sim.listRow = patch.listRow;
  if (patch.activity !== undefined) sim.activity = patch.activity;
  if (patch.stack !== undefined) sim.stack = patch.stack;
  if (patch.labelCandidates !== undefined) sim.labelCandidates = patch.labelCandidates;
  if (patch.checks !== undefined) sim.checks = patch.checks;
  if (patch.unsupportedRouting !== undefined) sim.unsupportedRouting = patch.unsupportedRouting;
  if (patch.failSummary !== undefined) sim.failSummary = patch.failSummary;
  if (patch.failRunAction !== undefined) sim.failRunAction = patch.failRunAction;
  if (patch.failRunActionOnExpectedAccountId !== undefined) {
    sim.failRunActionOnExpectedAccountId = patch.failRunActionOnExpectedAccountId;
  }
  if (patch.failUpdate !== undefined) sim.failUpdate = patch.failUpdate;
  if (patch.failSetLabels !== undefined) sim.failSetLabels = patch.failSetLabels;
  if (patch.runActionReply !== undefined) sim.runActionReply = patch.runActionReply;
  if (patch.actionReply !== undefined) sim.actionReply = patch.actionReply;
  if (patch.updateMutatesFixtures !== undefined) {
    sim.updateMutatesFixtures = patch.updateMutatesFixtures;
  }
  if (patch.gateRouting !== undefined) {
    sim.gateRouting = patch.gateRouting;
    sim.probeStarted = Deferred.makeUnsafe<void>();
    sim.probeRelease = Deferred.makeUnsafe<void>();
    sim.secondOriginProbeDone = Deferred.makeUnsafe<void>();
  }
  if (patch.gateRoutingIdentity !== undefined) {
    sim.gateRoutingIdentity = patch.gateRoutingIdentity;
    sim.probeStarted = Deferred.makeUnsafe<void>();
    sim.probeRelease = Deferred.makeUnsafe<void>();
  }
  if (patch.stallInvalidation !== undefined) {
    sim.stallInvalidation = patch.stallInvalidation;
    if (patch.stallInvalidation) {
      sim.invalidationStalled = Deferred.makeUnsafe<void>();
    }
  }
  if (patch.gateDetailOnRead !== undefined) {
    sim.gateDetailOnRead = patch.gateDetailOnRead;
    if (patch.gateDetailOnRead !== null) {
      sim.detailStalledStarted = Deferred.makeUnsafe<void>();
      sim.detailStalledRelease = Deferred.makeUnsafe<void>();
      sim.detailStalledSettled = Deferred.makeUnsafe<void>();
    }
  }
  if (patch.gateMutations !== undefined) {
    sim.gateMutations = patch.gateMutations;
    if (patch.gateMutations) {
      sim.mutationSent = Deferred.makeUnsafe<void>();
      sim.mutationRelease = Deferred.makeUnsafe<void>();
    }
  }
  if (patch.holdDetail !== undefined) sim.holdDetail = patch.holdDetail;
  if (patch.holdSummary !== undefined) sim.holdSummary = patch.holdSummary;
  if (patch.holdChecksAfterFirst !== undefined) {
    sim.holdChecksAfterFirst = patch.holdChecksAfterFirst;
    sim.counts.checks = 0;
  }
  if (patch.holdStack !== undefined) {
    sim.holdStack = patch.holdStack;
    if (patch.holdStack) {
      sim.stackReadSent = Deferred.makeUnsafe<void>();
    }
  }
  if (patch.incrementObservedAtOnRead !== undefined) {
    sim.incrementObservedAtOnRead = patch.incrementObservedAtOnRead;
  }
  if (patch.listEmptyForMerged !== undefined) sim.listEmptyForMerged = patch.listEmptyForMerged;
  if (patch.listEmptyWhenProjectScoped !== undefined) {
    sim.listEmptyWhenProjectScoped = patch.listEmptyWhenProjectScoped;
  }
  if (patch.crossRepo !== undefined) sim.crossRepo = patch.crossRepo;
  if (patch.recordReportState !== undefined) sim.recordReportState = patch.recordReportState;
  if (patch.symmetricOrigin !== undefined) sim.symmetricOrigin = patch.symmetricOrigin;
};

const installHostHandlers = (host: FakeHost, sim: HostSim, trace: StoryTrace) => {
  const isAlternate = () => sim.role === "alternate";
  const isSymmetric = () => sim.role === "symmetric";
  const isSymmetricOrigin = () => sim.symmetricOrigin === sim.environmentId;

  if (!isAlternate()) {
    host.setRpcHandler(WS_METHODS.pullRequestsRouting, ({ socket, request }) =>
      Effect.gen(function* () {
        trace.originProbeCount += 1;
        trace.identities.push(sim.traceLabel);
        trace.calls.push(isSymmetric() ? "source-probe" : `${sim.traceLabel}:identity`);
        if (sim.gateRouting) {
          trace.probeCount += 1;
          yield* Deferred.succeed(sim.probeStarted, undefined);
          yield* Deferred.await(sim.probeRelease);
        }
        if (sim.unsupportedRouting) {
          socket.sendExitDie(request.id, `Unknown request tag: ${WS_METHODS.pullRequestsRouting}`);
          return;
        }
        socket.sendExitSuccess(request.id, encodeRoutingResult(sim.routingResult));
        if (!sim.gateRouting && trace.originProbeCount === 2) {
          yield* Deferred.succeed(sim.secondOriginProbeDone, undefined);
        }
      }),
    );
  }

  if (isAlternate() || isSymmetric()) {
    host.setRpcHandler(WS_METHODS.pullRequestsRoutingIdentity, ({ socket, request }) =>
      Effect.gen(function* () {
        trace.alternateContacted += 1;
        trace.localIdentityInputs.push(request.payload);
        trace.identities.push(sim.traceLabel);
        trace.calls.push(isSymmetric() ? "alternate-probe" : `${sim.traceLabel}:identity`);
        if (sim.gateRoutingIdentity) {
          trace.probeCount += 1;
          yield* Deferred.succeed(sim.probeStarted, undefined);
          yield* Deferred.await(sim.probeRelease);
        }
        if (sim.unsupportedRouting) {
          socket.sendExitDie(request.id, `Unknown request tag: ${WS_METHODS.pullRequestsRouting}`);
          return;
        }
        socket.sendExitSuccess(request.id, encodeRoutingIdentity(sim.routingIdentity));
      }),
    );
  }

  host.setRpcHandler(WS_METHODS.pullRequestsSummary, ({ socket, request, interrupted }) => {
    if (sim.holdSummary) {
      return Deferred.await(interrupted).pipe(Effect.ensuring(Effect.void));
    }
    return Effect.sync(() => {
      const payload = (request.payload ?? {}) as { readonly allowStale?: boolean };
      trace.calls.push(`${sim.traceLabel}:read`);
      trace.summaryAllowStale.push(payload.allowStale);
      if (sim.failSummary !== null) {
        socket.sendExitFail(request.id, encodePrError(sim.failSummary));
        return;
      }
      sim.readLog.push("summary");
      sim.counts.totalReads += 1;
      sim.counts.summary += 1;
      const summary = sim.incrementObservedAtOnRead
        ? { ...sim.summary, observedAt: (sim.summary.observedAt ?? 0) + sim.counts.summary }
        : sim.summary;
      socket.sendExitSuccess(request.id, encodeSummary(summary));
    });
  });

  host.setRpcHandler(WS_METHODS.pullRequestsDetail, ({ socket, request, interrupted }) => {
    if (sim.holdDetail) {
      return Deferred.await(interrupted).pipe(Effect.ensuring(Effect.void));
    }
    return Effect.gen(function* () {
      const payload = (request.payload ?? {}) as {
        readonly number?: number;
        readonly repository?: string;
      };
      sim.readLog.push("detail");
      sim.counts.totalReads += 1;
      sim.counts.detail += 1;

      if (sim.crossRepo !== null && payload.repository === sim.crossRepo.repository) {
        sim.counts.crossDetail += 1;
        const crossDetail = makeDetail({
          projectId: sim.crossRepo.servingProject,
          repository: payload.repository,
          number: payload.number ?? sim.detail.number,
          state: "open",
          observedAt: 100,
        });
        if (socket.readyState === FakeWebSocket.OPEN) {
          socket.sendExitSuccess(request.id, encodeDetail(crossDetail));
        }
        return;
      }

      if (payload.number !== undefined) {
        sim.counts.detailByNumber.set(
          payload.number,
          (sim.counts.detailByNumber.get(payload.number) ?? 0) + 1,
        );
      }

      const snapshot: PullRequestDetail = {
        ...sim.detail,
        ...(payload.number !== undefined && sim.detail.number === 1 && payload.number !== 1
          ? { number: payload.number }
          : {}),
        ...(sim.incrementObservedAtOnRead
          ? { observedAt: (sim.detail.observedAt ?? 0) + sim.counts.totalReads }
          : {}),
      };

      if (sim.gateDetailOnRead !== null && sim.counts.detail === sim.gateDetailOnRead) {
        yield* Effect.gen(function* () {
          yield* Deferred.succeed(sim.detailStalledStarted, undefined);
          yield* Deferred.await(sim.detailStalledRelease);
          if (socket.readyState === FakeWebSocket.OPEN) {
            socket.sendExitSuccess(request.id, encodeDetail(snapshot));
          }
        }).pipe(Effect.ensuring(Deferred.succeed(sim.detailStalledSettled, undefined)));
        return;
      }

      if (socket.readyState === FakeWebSocket.OPEN) {
        socket.sendExitSuccess(request.id, encodeDetail(snapshot));
      }
    });
  });

  host.setRpcHandler(WS_METHODS.pullRequestsPreview, ({ socket, request }) =>
    Effect.sync(() => {
      sim.readLog.push("preview");
      sim.counts.totalReads += 1;
      sim.counts.preview += 1;
      if (sim.crossRepo !== null) {
        socket.sendExitSuccess(
          request.id,
          encodePreview(
            makePreview({
              projectId: sim.crossRepo.servingProject,
              repository: sim.crossRepo.repository,
              number: 9,
              title: sim.crossRepo.previewTitle ?? "External OSS PR",
              url: sim.crossRepo.previewUrl ?? "https://github.example.com/external/oss/pull/9",
            }),
          ),
        );
        return;
      }
      const preview = sim.incrementObservedAtOnRead
        ? { ...sim.preview, observedAt: (sim.preview.observedAt ?? 0) + sim.counts.totalReads }
        : sim.preview;
      socket.sendExitSuccess(request.id, encodePreview(preview));
    }),
  );

  host.setRpcHandler(WS_METHODS.pullRequestsList, ({ socket, request }) =>
    Effect.sync(() => {
      const payload = (request.payload ?? {}) as PullRequestListInput;
      sim.readLog.push(`list:${payload.state}`);
      sim.counts.totalReads += 1;
      if (payload.projectId !== undefined) {
        sim.counts.listByProject.set(
          payload.projectId,
          (sim.counts.listByProject.get(payload.projectId) ?? 0) + 1,
        );
      }
      const empty =
        (sim.listEmptyForMerged && payload.state === "merged") ||
        (sim.listEmptyWhenProjectScoped && payload.projectId !== undefined);
      socket.sendExitSuccess(
        request.id,
        encodeListResult(makeListResult(empty ? [] : [sim.listRow])),
      );
    }),
  );

  host.setRpcHandler(WS_METHODS.pullRequestsListStats, ({ socket, request }) =>
    Effect.sync(() => {
      sim.counts.listStats += 1;
      socket.sendExitSuccess(request.id, encodeListStatsResult({ stats: [] }));
    }),
  );

  host.setRpcHandler(WS_METHODS.pullRequestsActivity, ({ socket, request }) =>
    Effect.sync(() => {
      sim.counts.activity += 1;
      socket.sendExitSuccess(request.id, encodeActivity(sim.activity));
    }),
  );

  host.setRpcHandler(WS_METHODS.pullRequestsStack, ({ socket, request, interrupted }) => {
    if (sim.holdStack) {
      return Deferred.succeed(sim.stackReadSent, undefined).pipe(
        Effect.andThen(Deferred.await(interrupted)),
        Effect.ensuring(Effect.void),
      );
    }
    return Effect.sync(() => {
      sim.counts.stack += 1;
      socket.sendExitSuccess(request.id, encodeStack(sim.stack));
    });
  });

  host.setRpcHandler(WS_METHODS.pullRequestsLabelCandidates, ({ socket, request }) =>
    Effect.sync(() => {
      socket.sendExitSuccess(request.id, encodeLabelCandidates(sim.labelCandidates));
    }),
  );

  host.setRpcHandler(WS_METHODS.pullRequestsChecks, ({ socket, request, interrupted }) => {
    const readIndex = sim.counts.checks;
    sim.counts.checks += 1;
    if (sim.holdChecksAfterFirst && readIndex > 0) {
      return Deferred.await(interrupted).pipe(Effect.ensuring(Effect.void));
    }
    return Effect.sync(() => {
      socket.sendExitSuccess(request.id, encodeChecks(sim.checks));
    });
  });

  host.setRpcHandler(WS_METHODS.pullRequestsRunAction, ({ socket, request }) =>
    Effect.gen(function* () {
      const payload = request.payload as PullRequestActionInput & {
        readonly expectedAccountId?: string;
      };
      if (sim.gateMutations) {
        yield* Deferred.succeed(sim.mutationSent, undefined);
        yield* Deferred.await(sim.mutationRelease);
      }

      if (isSymmetric()) {
        const origin = isSymmetricOrigin();
        if (origin && payload.expectedAccountId !== undefined) {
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
        trace.calls.push(origin ? "source-write" : "alternate-write");
        socket.sendExitSuccess(request.id, null);
        return;
      }

      trace.calls.push(`${sim.traceLabel}:mutation`);
      trace.mutationInputs.push(request.payload);
      trace.mutations.push({
        environment: sim.traceLabel,
        action: payload.action,
        expectedAccountId: payload.expectedAccountId,
        expectedHeadSha: payload.expectedHeadSha,
      });

      if (sim.failRunActionOnExpectedAccountId !== null) {
        const rule = sim.failRunActionOnExpectedAccountId;
        const matches =
          (rule.anyExpected === true && payload.expectedAccountId !== undefined) ||
          (rule.expectedAccountId !== undefined &&
            payload.expectedAccountId === rule.expectedAccountId);
        if (matches) {
          socket.sendExitFail(request.id, encodePrError(rule.error));
          return;
        }
      }

      if (sim.failRunAction !== null) {
        socket.sendExitFail(request.id, encodePrError(sim.failRunAction));
        return;
      }

      if (sim.runActionReply === "update-detail-merged") {
        sim.detail = { ...sim.detail, state: "merged" };
        socket.sendExitSuccess(request.id, encodeSummary(sim.actionReply));
        return;
      }

      if (sim.runActionReply === "summary-reply") {
        const reply = sim.actionReply;
        sim.detail = {
          ...sim.detail,
          state: reply.state,
          isDraft: reply.isDraft ?? sim.detail.isDraft,
          ...(reply.autoMergeEnabled === undefined
            ? {}
            : { autoMergeEnabled: reply.autoMergeEnabled }),
          updatedAt: reply.updatedAt,
          observedAt: reply.observedAt,
        };
        socket.sendExitSuccess(request.id, encodeSummary(reply));
        return;
      }

      if (sim.runActionReply === "update-state-and-push-refresh") {
        const nextState =
          payload.action === "close" ? "closed" : payload.action === "merge" ? "merged" : "open";
        sim.detail = { ...sim.detail, state: nextState };
        sim.summary = { ...sim.summary, state: nextState };
        sim.listRow = { ...sim.listRow, state: nextState };
        sim.multiClientRevision += 1;
        sim.refreshHub?.push(sim.multiClientRevision);
        socket.sendExitSuccess(request.id, null);
        return;
      }

      socket.sendExitSuccess(request.id, null);
    }),
  );

  host.setRpcHandler(WS_METHODS.pullRequestsUpdate, ({ socket, request }) =>
    Effect.gen(function* () {
      const payload = request.payload as { readonly title?: string };
      if (sim.gateMutations) {
        yield* Deferred.succeed(sim.mutationSent, undefined);
        yield* Deferred.await(sim.mutationRelease);
      }
      if (sim.failUpdate !== null) {
        socket.sendExitFail(request.id, encodePrError(sim.failUpdate));
        return;
      }
      if (sim.updateMutatesFixtures && payload.title !== undefined) {
        sim.detail = { ...sim.detail, title: payload.title };
        sim.preview = { ...sim.preview, title: payload.title };
        sim.listRow = { ...sim.listRow, title: payload.title };
      }
      socket.sendExitSuccess(request.id, null);
    }),
  );

  host.setRpcHandler(WS_METHODS.pullRequestsSetLabels, ({ socket, request }) =>
    Effect.gen(function* () {
      if (sim.gateMutations) {
        yield* Deferred.succeed(sim.mutationSent, undefined);
        yield* Deferred.await(sim.mutationRelease);
      }
      if (sim.failSetLabels !== null) {
        socket.sendExitFail(request.id, encodePrError(sim.failSetLabels));
        return;
      }
      socket.sendExitSuccess(request.id, null);
    }),
  );

  host.setRpcHandler(WS_METHODS.pullRequestsInvalidate, ({ socket, request, interrupted }) =>
    Effect.gen(function* () {
      trace.calls.push(`${sim.traceLabel}:invalidate`);
      trace.invalidations.push({ environment: sim.traceLabel, input: request.payload });
      if (sim.stallInvalidation) {
        yield* Deferred.succeed(sim.invalidationStalled, undefined);
        yield* Deferred.await(interrupted).pipe(Effect.ensuring(Effect.void));
        return;
      }
      socket.sendExitSuccess(request.id, null);
    }),
  );

  host.setRpcHandler(WS_METHODS.pullRequestsReportState, ({ socket, request }) =>
    Effect.gen(function* () {
      if (sim.recordReportState) {
        yield* Queue.offer(sim.reportedStates, request.payload);
      }
      socket.sendExitSuccess(request.id, null);
    }),
  );

  host.setRpcHandler(WS_METHODS.pullRequestsLinkedThreads, ({ socket, request }) =>
    Effect.sync(() => {
      Queue.offerUnsafe(sim.prLinkedReads, undefined);
      socket.sendExitSuccess(request.id, encodeLinkedThreads({ threads: [] }));
    }),
  );

  host.setRpcHandler(WS_METHODS.issuesLinkedThreads, ({ socket, request }) =>
    Effect.sync(() => {
      Queue.offerUnsafe(sim.issueLinkedReads, undefined);
      socket.sendExitSuccess(request.id, encodeIssueLinkedThreads({ threads: [] }));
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
  options?: { readonly omitProfileStore?: boolean },
): Effect.Effect<A, E | EnvironmentRegistry.EnvironmentNotRegisteredError> => {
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

const getRouter = (session: ClientSession, routerName?: string) => {
  if (routerName === undefined) return createPullRequestRouter();
  let router = session.routers.get(routerName);
  if (router === undefined) {
    router = createPullRequestRouter();
    session.routers.set(routerName, router);
  }
  return router;
};

type MountAtomSpec =
  | { readonly kind: "detail"; readonly as: string; readonly input: PullRequestRef }
  | { readonly kind: "preview"; readonly as: string; readonly input: PullRequestRef }
  | { readonly kind: "previewCard"; readonly as: string; readonly input: PullRequestRef }
  | {
      readonly kind: "linkedSummary";
      readonly as: string;
      readonly input: PullRequestRef;
      readonly standaloneRefreshes?: boolean;
    }
  | { readonly kind: "list"; readonly as: string; readonly input: PullRequestListInput }
  | { readonly kind: "listStats"; readonly as: string; readonly input: PullRequestListStatsInput }
  | { readonly kind: "activity"; readonly as: string; readonly input: PullRequestRef }
  | { readonly kind: "labelCandidates"; readonly as: string; readonly input: PullRequestRef }
  | { readonly kind: "checks"; readonly as: string; readonly input: PullRequestRef }
  | {
      readonly kind: "stack";
      readonly as: string;
      readonly input: PullRequestRef;
      readonly withRefreshes?: boolean;
    }
  | { readonly kind: "linkedThreads"; readonly as: string; readonly input: PullRequestRef }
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

const flushRegistry = (registry: AtomRegistry.AtomRegistry) =>
  Effect.callback<void>((resume) => {
    registry.schedulerAsync.makeDispatcher().scheduleTask(() => resume(Effect.void), 0);
  });

export const PullRequests = {
  ORIGIN_HOST,
  LOCAL_HOST,
  LOCAL_ORIGIN_HOST,
  ACTION_REFERENCE,
  ACTION_REPLY,
  makeRoutingResult,
  makeRoutingIdentity,
  makeSummary,
  makeDetail,
  makePreview,
  makeListEntry,
  makeActivity,
  makeStack,
  turnSignal,

  defineUnsupportedHost(id: string, httpBaseUrl: string): HostRef {
    return Host.define(id, {
      label: "Unsupported",
      httpBaseUrl,
      orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
    });
  },

  setupHost(hostRef: HostRef, options: HostSimOptions = {}): StoryStep {
    return doStep(`setup PullRequests handlers on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getContext(state);
        const host = state.host(hostRef);
        const sim: HostSim = {
          environmentId: hostRef.environmentId,
          traceLabel: options.traceLabel ?? hostRef.environmentId,
          role: options.role ?? "origin",
          routingResult: makeRoutingResult(options.routingResult),
          routingIdentity: makeRoutingIdentity(options.routingIdentity),
          summary: options.summary ?? makeSummary(),
          detail: options.detail ?? makeDetail(options.patchDetail),
          preview: options.preview ?? makePreview(),
          listRow: options.listRow ?? makeListEntry(),
          activity: options.activity ?? makeActivity(),
          stack: options.stack === undefined ? null : options.stack,
          labelCandidates: options.labelCandidates ?? { candidates: [], truncated: false },
          checks:
            options.checks === undefined
              ? { state: "open", checks: [], observedAt: 100 }
              : options.checks,
          unsupportedRouting: options.unsupportedRouting ?? false,
          failSummary: options.failSummary ?? null,
          failRunAction: options.failRunAction ?? null,
          failRunActionOnExpectedAccountId: options.failRunActionOnExpectedAccountId ?? null,
          failUpdate: options.failUpdate ?? null,
          failSetLabels: options.failSetLabels ?? null,
          runActionReply: options.runActionReply ?? "null",
          actionReply: options.actionReply ?? ACTION_REPLY,
          updateMutatesFixtures: options.updateMutatesFixtures ?? false,
          gateRouting: options.gateRouting ?? false,
          gateRoutingIdentity: options.gateRoutingIdentity ?? false,
          stallInvalidation: options.stallInvalidation ?? false,
          gateDetailOnRead: options.gateDetailOnRead ?? null,
          gateMutations: options.gateMutations ?? false,
          holdDetail: options.holdDetail ?? false,
          holdSummary: options.holdSummary ?? false,
          holdChecksAfterFirst: options.holdChecksAfterFirst ?? false,
          holdStack: options.holdStack ?? false,
          incrementObservedAtOnRead: options.incrementObservedAtOnRead ?? false,
          listEmptyForMerged: options.listEmptyForMerged ?? false,
          listEmptyWhenProjectScoped: options.listEmptyWhenProjectScoped ?? false,
          crossRepo: options.crossRepo ?? null,
          recordReportState: options.recordReportState ?? false,
          symmetricOrigin: options.symmetricOrigin ?? null,
          multiClientRevision: 0,
          refreshHub: undefined,
          linkedThreadHub: undefined,
          rememberedRefreshSubs: 0,
          readLog: [],
          counts: {
            totalReads: 0,
            detail: 0,
            detailByNumber: new Map(),
            crossDetail: 0,
            activity: 0,
            listByProject: new Map(),
            listStats: 0,
            stack: 0,
            preview: 0,
            summary: 0,
            checks: 0,
          },
          reportedStates: yield* Queue.unbounded<unknown>(),
          prLinkedReads: yield* Queue.unbounded<void>(),
          issueLinkedReads: yield* Queue.unbounded<void>(),
          probeStarted: Deferred.makeUnsafe<void>(),
          probeRelease: Deferred.makeUnsafe<void>(),
          secondOriginProbeDone: Deferred.makeUnsafe<void>(),
          invalidationStalled: Deferred.makeUnsafe<void>(),
          detailStalledStarted: Deferred.makeUnsafe<void>(),
          detailStalledRelease: Deferred.makeUnsafe<void>(),
          detailStalledSettled: Deferred.makeUnsafe<void>(),
          mutationSent: Deferred.makeUnsafe<void>(),
          mutationRelease: Deferred.makeUnsafe<void>(),
          stackReadSent: Deferred.makeUnsafe<void>(),
        };

        if (options.refreshStream === "silent") {
          host.setRpcHandler(WS_METHODS.pullRequestsSubscribeRefreshes, holdUntilInterrupted);
        } else if (options.refreshStream === "hub") {
          sim.refreshHub = installStreamHub(
            host,
            WS_METHODS.pullRequestsSubscribeRefreshes,
            encodeRefreshSignal,
          );
        }

        if (options.linkedThreadRefreshStream === true) {
          sim.linkedThreadHub = installStreamHub<number>(
            host,
            WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes,
            (revision) => revision,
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

  setSymmetricOrigin(originRef: HostRef, hosts: ReadonlyArray<HostRef>): StoryStep {
    return doStep(`set symmetric routing origin to ${originRef.environmentId}`, (state) => {
      for (const ref of hosts) {
        requireHostSim(state, ref).symmetricOrigin = originRef.environmentId;
      }
    });
  },

  setGrantedScopes(
    hostRef: HostRef,
    scopes: Parameters<FakeHost["setGrantedScopes"]>[0],
  ): StoryStep {
    return doStep(`set granted scopes on ${hostRef.environmentId}`, (state) => {
      state.host(hostRef).setGrantedScopes(scopes);
    });
  },

  setPermission(hostRef: HostRef, permission: PullRequestRoutingPermission): StoryStep {
    return doStep(`set routing permission ${hostRef.environmentId} -> ${permission}`, (state) =>
      Effect.gen(function* () {
        const entries = yield* SubscriptionRef.get(state.registry().entries);
        const entry = entries.get(hostRef.environmentId);
        if (entry === undefined) {
          throw new Error(`Environment '${hostRef.environmentId}' is not registered`);
        }
        const permissions = yield* PullRequestRoutingPermissions.pipe(
          Effect.provide(state.runtimeContext()),
        );
        yield* permissions.set(entry, permission);
      }),
    );
  },

  registerSshHost(
    hostRef: HostRef,
    options: {
      readonly profile: SshConnectionProfile;
      readonly bearerToken: string;
    },
  ): StoryStep {
    return doStep(`register SSH host ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const targetHost = state.host(hostRef);
        state.platform.ssh.setPrepareHandler(() =>
          Effect.succeed({
            bearerToken: options.bearerToken,
            bootstrap: {
              httpBaseUrl: targetHost.httpBaseUrl,
              wsBaseUrl: targetHost.wsBaseUrl,
              pairingToken: null,
              target: options.profile.target,
            },
          }),
        );
        yield* state.registry().register(
          new SshConnectionRegistration({
            target: new SshConnectionTarget({
              environmentId: hostRef.environmentId,
              connectionId: options.profile.connectionId,
              label: options.profile.label,
            }),
            profile: options.profile,
            credential: new BearerConnectionCredential({ token: options.bearerToken }),
          }),
        );
      }),
    );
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

  reemitServerConfig(hostRef: HostRef): StoryStep {
    return doStep(`re-emit server config snapshot on ${hostRef.environmentId}`, (state) => {
      const host = state.host(hostRef);
      host.pushServerConfig({
        version: 1,
        type: "snapshot",
        config: host.serverConfig,
      });
    });
  },

  reconnect(
    hostRef: HostRef,
    options: { readonly advanceDuration: Duration.Input; readonly minGeneration: number },
  ): StoryStep {
    return doStep(`reconnect ${hostRef.environmentId} (gen >= ${options.minGeneration})`, (state) =>
      Effect.gen(function* () {
        const host = state.host(hostRef);
        const latest = host.sockets.at(-1);
        if (latest !== undefined) {
          while (latest.readyState === FakeWebSocket.CONNECTING) {
            yield* Effect.yieldNow;
          }
        }
        host.dropSockets();
        yield* state.awaitState(
          hostRef.environmentId,
          (connectionState) => connectionState.phase === "backoff",
          "backoff after drop",
        );
        yield* TestClock.adjust(options.advanceDuration);
        yield* Effect.yieldNow;
        yield* state.awaitState(
          hostRef.environmentId,
          (connectionState) =>
            connectionState.phase === "connected" &&
            connectionState.generation >= options.minGeneration,
          `reconnected gen >= ${options.minGeneration}`,
        );
      }),
    );
  },

  openClient(
    options: {
      readonly name?: string;
      readonly clearCache?: boolean;
      readonly trackAnswers?: boolean;
      readonly trackHeld?: {
        readonly listInput: PullRequestListInput;
        readonly initialEntries?: ReadonlyArray<PullRequestListEntry>;
        readonly initialTitle?: string;
      };
    } = {},
  ): StoryStep {
    const clientName = options.name ?? "default";
    return doStep(`open PullRequests client '${clientName}'`, (state) =>
      Effect.gen(function* () {
        const ctx = getContext(state);
        const existing = ctx.clients.get(clientName);
        if (existing !== undefined) {
          ctx.clients.delete(clientName);
          yield* Scope.close(existing.scope, Exit.void);
        }
        if (options.clearCache === true) {
          state.storage.queryCache.clear();
        }

        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() =>
          Effect.suspend(() =>
            ctx.clients.get(clientName)?.scope === scope
              ? Scope.close(scope, Exit.void).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      ctx.clients.delete(clientName);
                    }),
                  ),
                )
              : Effect.void,
          ),
        );

        const registry = yield* atomRegistry().pipe(Scope.provide(scope));
        const clock = yield* Clock.Clock;
        const scheduler = yield* Scheduler.Scheduler;
        const atomRuntime = Atom.runtime(
          Layer.mergeAll(
            state.runtimeLayer(),
            Layer.succeed(Clock.Clock, clock),
            Layer.succeed(Scheduler.Scheduler, scheduler),
          ),
        );

        const actionReplies: ClientSession["actionReplies"] = [];
        const listAnswers: ClientSession["listAnswers"] = [];
        const stateRef = {
          observedTitle: options.trackHeld?.initialTitle ?? "",
          heldEntries:
            options.trackHeld?.initialEntries ?? ([] as ReadonlyArray<PullRequestListEntry>),
        };

        const onAnswer: PullRequestAnswerHandlers = {
          ...(options.trackAnswers === true
            ? {
                actionReply: (target, reply) =>
                  Effect.sync(() => {
                    actionReplies.push({ target, reply });
                  }),
                list: (_target, value) =>
                  Effect.sync(() => {
                    listAnswers.push(value.entries);
                  }),
              }
            : {}),
          ...(options.trackHeld !== undefined
            ? {
                detail: (_target, detail) =>
                  Effect.sync(() => {
                    stateRef.observedTitle = detail.title;
                  }),
                acceptedEdit: (_target, edit) =>
                  Effect.sync(() => {
                    stateRef.observedTitle = edit.title ?? stateRef.observedTitle;
                    stateRef.heldEntries = editHeldPullRequestListEntries(
                      options.trackHeld!.listInput,
                      stateRef.heldEntries,
                      () => [edit],
                    );
                  }),
              }
            : {}),
        };

        const atoms = createPullRequestEnvironmentAtoms(atomRuntime, onAnswer);
        const session: ClientSession = {
          scope,
          atomRuntime,
          atoms,
          issues: createIssueEnvironmentAtoms(atomRuntime),
          sessions: createEnvironmentSessionAtoms(atomRuntime),
          registry,
          mounted: new Map(),
          routers: new Map(),
          inFlight: new Map(),
          watchedLatches: new Map(),
          actionReplies,
          listAnswers,
          get observedTitle() {
            return stateRef.observedTitle;
          },
          set observedTitle(value: string) {
            stateRef.observedTitle = value;
          },
          get heldEntries() {
            return stateRef.heldEntries;
          },
          set heldEntries(value: ReadonlyArray<PullRequestListEntry>) {
            stateRef.heldEntries = value;
          },
          lastResult: undefined,
          lastForkOutcomes: [],
        };
        ctx.clients.set(clientName, session);
      }),
    );
  },

  closeClient(name = "default"): StoryStep {
    return doStep(`close PullRequests client '${name}'`, (state) =>
      Effect.gen(function* () {
        const ctx = getContext(state);
        const existing = ctx.clients.get(name);
        if (existing !== undefined) {
          ctx.clients.delete(name);
          yield* Scope.close(existing.scope, Exit.void);
        }
      }),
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
          const envId = hostRef.environmentId;

          for (const spec of specs) {
            let entry: MountedAtomEntry;
            if (spec.kind === "detail") {
              entry = makeMountedEntry(
                session.registry,
                session.atoms.detail({ environmentId: envId, input: spec.input }),
              );
            } else if (spec.kind === "preview") {
              entry = makeMountedEntry(
                session.registry,
                session.atoms.preview({ environmentId: envId, input: spec.input }),
              );
            } else if (spec.kind === "previewCard") {
              entry = makeMountedEntry(
                session.registry,
                session.atoms.previewCard({ environmentId: envId, input: spec.input }),
              );
            } else if (spec.kind === "linkedSummary") {
              const family =
                spec.standaloneRefreshes === true
                  ? createLinkedPullRequestSummaryAtomFamily(session.atomRuntime)
                  : createLinkedPullRequestSummaryAtomFamily(
                      session.atomRuntime,
                      session.atoms.refreshes,
                    );
              entry = makeMountedEntry(
                session.registry,
                family({ environmentId: envId, input: spec.input }),
              );
            } else if (spec.kind === "list") {
              entry = makeMountedEntry(
                session.registry,
                session.atoms.list({ environmentId: envId, input: spec.input }),
              );
            } else if (spec.kind === "listStats") {
              entry = makeMountedEntry(
                session.registry,
                session.atoms.listStats({ environmentId: envId, input: spec.input }),
              );
            } else if (spec.kind === "activity") {
              entry = makeMountedEntry(
                session.registry,
                session.atoms.activity({ environmentId: envId, input: spec.input }),
              );
            } else if (spec.kind === "labelCandidates") {
              entry = makeMountedEntry(
                session.registry,
                session.atoms.labelCandidates({ environmentId: envId, input: spec.input }),
              );
            } else if (spec.kind === "checks") {
              entry = makeMountedEntry(
                session.registry,
                session.atoms.checks({ environmentId: envId, input: spec.input }),
              );
            } else if (spec.kind === "stack") {
              const target = { environmentId: envId, input: spec.input };
              const family =
                spec.withRefreshes === true
                  ? createPullRequestStackAtomFamily(session.atomRuntime, session.atoms.refreshes)
                  : createPullRequestStackAtomFamily(session.atomRuntime);
              entry = makeMountedEntry(session.registry, family(target), family.answered(target));
            } else if (spec.kind === "linkedThreads") {
              entry = makeMountedEntry(
                session.registry,
                session.atoms.linkedThreads({ environmentId: envId, input: spec.input }),
              );
            } else if (spec.kind === "issueLinkedThreads") {
              entry = makeMountedEntry(
                session.registry,
                session.issues.linkedThreads({ environmentId: envId, input: spec.input }),
              );
            } else {
              if (spec.fromList !== undefined) {
                const listAtom = requireMounted(session, spec.fromList).atom as Atom.Atom<
                  AsyncResult.AsyncResult<PullRequestListResult, unknown>
                >;
                session.heldEntries = valueOf(
                  session.registry,
                  pullRequestHostAnswer(listAtom),
                ).entries;
              }
              const retainedAtom = heldPullRequestListEntriesAtom(
                envId,
                spec.input,
                session.heldEntries,
              );
              entry = {
                atom: retainedAtom as unknown as Atom.Atom<
                  AsyncResult.AsyncResult<unknown, unknown>
                >,
                awaitResult: () => Effect.void,
              };
            }

            session.mounted.set(spec.as, entry);
            const unmount = session.registry.mount(entry.atom);
            yield* Scope.addFinalizer(session.scope, Effect.sync(unmount));

            if (spec.kind === "retainedList" || loadMode === "none") continue;
            if (loadMode === "execute") {
              yield* Effect.promise(() => executeAtomQuery(session.registry, entry.atom));
            } else if (loadMode === "getResult") {
              yield* entry.awaitResult();
            } else {
              yield* entry.awaitResult(true);
            }
          }
        }),
    );
  },

  awaitSessionCapability(
    hostRef: HostRef,
    capability: "linkedThreadRefreshes",
    options?: { readonly client?: string },
  ): StoryStep {
    return doStep(`await session capability ${capability} on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const session = requireClient(state, options?.client);
        const configAtom = session.sessions.initialConfigValueAtom(hostRef.environmentId);
        const unmount = session.registry.mount(configAtom);
        yield* Scope.addFinalizer(session.scope, Effect.sync(unmount));
        yield* awaitAtom(
          session.registry,
          configAtom,
          (config) => config?.environment.capabilities[capability] === true,
        );
      }),
    );
  },

  refreshAtom(
    name: string,
    options?: { readonly client?: string; readonly execute?: boolean },
  ): StoryStep {
    return doStep(`refresh atom '${name}'`, (state) =>
      Effect.gen(function* () {
        const session = requireClient(state, options?.client);
        const entry = requireMounted(session, name);
        if (options?.execute === true) {
          yield* Effect.promise(() =>
            executeAtomQuery(session.registry, entry.atom, { refresh: true }),
          );
        } else {
          session.registry.refresh(entry.atom);
        }
      }),
    );
  },

  awaitSettled(name: string, options?: { readonly client?: string }): StoryStep {
    return doStep(`await atom '${name}' settled`, (state) => {
      const session = requireClient(state, options?.client);
      return awaitAtomSettled(session.registry, requireMounted(session, name).atom).pipe(
        Effect.asVoid,
      );
    });
  },

  awaitResult(
    name: string,
    options?: { readonly client?: string; readonly suspendOnWaiting?: boolean },
  ): StoryStep {
    return doStep(`await atom '${name}' result`, (state) => {
      const session = requireClient(state, options?.client);
      return requireMounted(session, name).awaitResult(options?.suspendOnWaiting);
    });
  },

  awaitAtomMatch(
    name: string,
    predicate: (value: unknown) => boolean,
    options?: { readonly client?: string },
  ): StoryStep {
    return doStep(`await atom '${name}' matches expected state`, (state) => {
      const session = requireClient(state, options?.client);
      return awaitAtomSuccess(session.registry, requireMounted(session, name).atom, predicate).pipe(
        Effect.asVoid,
      );
    });
  },

  watchAtom(
    name: string,
    predicate: (value: unknown) => boolean,
    options?: { readonly client?: string },
  ): StoryStep {
    return doStep(`watch atom '${name}'`, (state) =>
      Effect.gen(function* () {
        const session = requireClient(state, options?.client);
        const entry = requireMounted(session, name);
        const latch = Latch.makeUnsafe();
        session.watchedLatches.set(name, latch);
        const stop = session.registry.subscribe(entry.atom, (result) => {
          if (AsyncResult.isSuccess(result) && predicate(result.value)) {
            latch.openUnsafe();
          }
        });
        yield* Scope.addFinalizer(session.scope, Effect.sync(stop));
      }),
    );
  },

  awaitWatchedAtom(name: string, options?: { readonly client?: string }): StoryStep {
    return doStep(`await watched atom '${name}'`, (state) => {
      const session = requireClient(state, options?.client);
      const latch = session.watchedLatches.get(name);
      if (latch === undefined) {
        throw new Error(`Atom '${name}' is not being watched`);
      }
      return latch.await;
    });
  },

  routeAction(
    hostRef: HostRef,
    input: PullRequestActionInput,
    options?: {
      readonly router?: string;
      readonly omitProfileStore?: boolean;
      readonly allowFailure?: boolean;
      readonly client?: string;
    },
  ): StoryStep {
    return doStep(`route pullRequestsRunAction on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const session = requireClient(state, options?.client);
        const route = getRouter(session, options?.router);
        const exit = yield* Effect.exit(
          runRoutedOn(
            state,
            session,
            hostRef.environmentId,
            route(WS_METHODS.pullRequestsRunAction, input),
            options?.omitProfileStore === undefined
              ? undefined
              : { omitProfileStore: options.omitProfileStore },
          ),
        );
        session.lastResult = exit;
        if (options?.allowFailure !== true && Exit.isFailure(exit)) {
          return yield* Effect.failCause(exit.cause);
        }
      }),
    );
  },

  routeSummary(
    hostRef: HostRef,
    input: PullRequestRef,
    options?: {
      readonly router?: string;
      readonly allowFailure?: boolean;
      readonly client?: string;
    },
  ): StoryStep {
    return doStep(`route pullRequestsSummary on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const session = requireClient(state, options?.client);
        const route = getRouter(session, options?.router);
        const exit = yield* Effect.exit(
          runRoutedOn(
            state,
            session,
            hostRef.environmentId,
            route(WS_METHODS.pullRequestsSummary, input),
          ),
        );
        session.lastResult = exit;
        if (options?.allowFailure !== true && Exit.isFailure(exit)) {
          return yield* Effect.failCause(exit.cause);
        }
      }),
    );
  },

  routeDetail(
    hostRef: HostRef,
    input: PullRequestRef,
    options?: { readonly router?: string; readonly client?: string },
  ): StoryStep {
    return doStep(`route pullRequestsDetail on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const session = requireClient(state, options?.client);
        const route = getRouter(session, options?.router);
        const exit = yield* Effect.exit(
          runRoutedOn(
            state,
            session,
            hostRef.environmentId,
            route(WS_METHODS.pullRequestsDetail, input),
          ),
        );
        session.lastResult = exit;
        if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause);
      }),
    );
  },

  routeInvalidate(
    hostRef: HostRef,
    input: PullRequestInvalidateInput,
    options?: { readonly router?: string; readonly client?: string },
  ): StoryStep {
    return doStep(`route pullRequestsInvalidate on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const session = requireClient(state, options?.client);
        const route = getRouter(session, options?.router);
        const exit = yield* Effect.exit(
          runRoutedOn(
            state,
            session,
            hostRef.environmentId,
            route(WS_METHODS.pullRequestsInvalidate, input),
          ),
        );
        session.lastResult = exit;
        if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause);
      }),
    );
  },

  resetRouter(name: string, options?: { readonly client?: string }): StoryStep {
    return doStep(`reset router '${name}'`, (state) => {
      requireClient(state, options?.client).routers.delete(name);
    });
  },

  forkRouteAction(
    forkName: string,
    hostRef: HostRef,
    input: PullRequestActionInput,
    options?: { readonly client?: string },
  ): StoryStep {
    return doStep(`fork routed action '${forkName}' on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const session = requireClient(state, options?.client);
        const route = createPullRequestRouter();
        const fiber = yield* Effect.exit(
          runRoutedOn(
            state,
            session,
            hostRef.environmentId,
            route(WS_METHODS.pullRequestsRunAction, input),
          ),
        ).pipe(Effect.forkIn(session.scope));
        session.inFlight.set(forkName, fiber);
      }),
    );
  },

  forkRouteSummary(
    forkName: string,
    hostRef: HostRef,
    input: PullRequestRef,
    options?: { readonly client?: string },
  ): StoryStep {
    return doStep(`fork routed summary '${forkName}' on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const session = requireClient(state, options?.client);
        const route = createPullRequestRouter();
        const fiber = yield* Effect.exit(
          runRoutedOn(
            state,
            session,
            hostRef.environmentId,
            route(WS_METHODS.pullRequestsSummary, input),
          ),
        ).pipe(Effect.forkIn(session.scope));
        session.inFlight.set(forkName, fiber);
      }),
    );
  },

  runAction(
    hostRef: HostRef,
    input: RunActionInput,
    options?: { readonly allowFailure?: boolean; readonly client?: string },
  ): StoryStep {
    return doStep(`run PR action '${input.action}' on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const session = requireClient(state, options?.client);
        const exit = yield* Effect.exit(
          session.atoms.runAction.run(session.registry, {
            environmentId: hostRef.environmentId,
            input,
          }),
        );
        session.lastResult = exit;
        if (options?.allowFailure !== true && Exit.isFailure(exit)) {
          return yield* Effect.failCause(exit.cause);
        }
      }),
    );
  },

  forkAction(
    forkName: string,
    hostRef: HostRef,
    input: RunActionInput,
    options?: { readonly startImmediately?: boolean; readonly client?: string },
  ): StoryStep {
    return doStep(`fork PR action '${forkName}' (${input.action})`, (state) =>
      Effect.gen(function* () {
        const session = requireClient(state, options?.client);
        const fiber = yield* Effect.exit(
          session.atoms.runAction.run(session.registry, {
            environmentId: hostRef.environmentId,
            input,
          }),
        ).pipe(
          Effect.forkIn(
            session.scope,
            options?.startImmediately === undefined
              ? undefined
              : { startImmediately: options.startImmediately },
          ),
        );
        session.inFlight.set(forkName, fiber);
      }),
    );
  },

  forkUpdate(
    forkName: string,
    hostRef: HostRef,
    input: PullRequestUpdateInput,
    options?: { readonly client?: string },
  ): StoryStep {
    return doStep(`fork PR update '${forkName}'`, (state) =>
      Effect.gen(function* () {
        const session = requireClient(state, options?.client);
        const fiber = yield* Effect.exit(
          session.atoms.update.run(session.registry, {
            environmentId: hostRef.environmentId,
            input,
          }),
        ).pipe(Effect.forkIn(session.scope));
        session.inFlight.set(forkName, fiber);
      }),
    );
  },

  forkSetLabels(
    forkName: string,
    hostRef: HostRef,
    input: SetLabelsInput,
    options?: { readonly client?: string },
  ): StoryStep {
    return doStep(`fork PR setLabels '${forkName}'`, (state) =>
      Effect.gen(function* () {
        const session = requireClient(state, options?.client);
        const fiber = yield* Effect.exit(
          session.atoms.setLabels.run(session.registry, {
            environmentId: hostRef.environmentId,
            input,
          }),
        ).pipe(Effect.forkIn(session.scope));
        session.inFlight.set(forkName, fiber);
      }),
    );
  },

  joinFork(forkName: string, options?: { readonly client?: string }): StoryStep {
    return doStep(`join fork '${forkName}'`, (state) =>
      Effect.gen(function* () {
        const session = requireClient(state, options?.client);
        const fiber = session.inFlight.get(forkName);
        if (fiber === undefined) throw new Error(`No in-flight fork named '${forkName}'`);
        session.inFlight.delete(forkName);
        session.lastResult = yield* Fiber.join(fiber);
      }),
    );
  },

  joinForks(forkNames: ReadonlyArray<string>, options?: { readonly client?: string }): StoryStep {
    return doStep(`join forks ${forkNames.join(", ")}`, (state) =>
      Effect.gen(function* () {
        const session = requireClient(state, options?.client);
        const fibers = forkNames.map((name) => {
          const fiber = session.inFlight.get(name);
          if (fiber === undefined) throw new Error(`No in-flight fork named '${name}'`);
          session.inFlight.delete(name);
          return fiber;
        });
        const results = yield* Fiber.joinAll(fibers);
        session.lastForkOutcomes = results.map((result) => result._tag);
      }),
    );
  },

  interruptFork(forkName: string, options?: { readonly client?: string }): StoryStep {
    return doStep(`interrupt fork '${forkName}'`, (state) =>
      Effect.gen(function* () {
        const session = requireClient(state, options?.client);
        const fiber = session.inFlight.get(forkName);
        if (fiber === undefined) throw new Error(`No in-flight fork named '${forkName}'`);
        session.inFlight.delete(forkName);
        yield* Fiber.interrupt(fiber);
      }),
    );
  },

  awaitProbeStarted(hostRef: HostRef): StoryStep {
    return doStep(`await routing probe started on ${hostRef.environmentId}`, (state) =>
      Deferred.await(requireHostSim(state, hostRef).probeStarted),
    );
  },

  releaseProbe(hostRef: HostRef): StoryStep {
    return doStep(`release routing probe on ${hostRef.environmentId}`, (state) =>
      Deferred.succeed(requireHostSim(state, hostRef).probeRelease, undefined).pipe(Effect.asVoid),
    );
  },

  awaitSecondOriginProbe(hostRef: HostRef): StoryStep {
    return doStep(`await second origin routing probe on ${hostRef.environmentId}`, (state) =>
      Deferred.await(requireHostSim(state, hostRef).secondOriginProbeDone),
    );
  },

  awaitInvalidationStalled(hostRef: HostRef): StoryStep {
    return doStep(`await invalidation stalled on ${hostRef.environmentId}`, (state) =>
      Deferred.await(requireHostSim(state, hostRef).invalidationStalled),
    );
  },

  awaitDetailStalled(hostRef: HostRef): StoryStep {
    return doStep(`await detail read stalled on ${hostRef.environmentId}`, (state) =>
      Deferred.await(requireHostSim(state, hostRef).detailStalledStarted),
    );
  },

  releaseDetailStall(hostRef: HostRef): StoryStep {
    return doStep(`release stalled detail read on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const sim = requireHostSim(state, hostRef);
        yield* Deferred.succeed(sim.detailStalledRelease, undefined);
        yield* Deferred.await(sim.detailStalledSettled);
      }),
    );
  },

  awaitMutationSent(hostRef: HostRef): StoryStep {
    return doStep(`await mutation sent on ${hostRef.environmentId}`, (state) =>
      Deferred.await(requireHostSim(state, hostRef).mutationSent),
    );
  },

  releaseMutation(hostRef: HostRef): StoryStep {
    return doStep(`release gated mutation on ${hostRef.environmentId}`, (state) =>
      Deferred.succeed(requireHostSim(state, hostRef).mutationRelease, undefined).pipe(
        Effect.asVoid,
      ),
    );
  },

  awaitStackReadSent(hostRef: HostRef): StoryStep {
    return doStep(`await stack read sent on ${hostRef.environmentId}`, (state) =>
      Deferred.await(requireHostSim(state, hostRef).stackReadSent),
    );
  },

  rememberRefreshSubscriptions(hostRef: HostRef): StoryStep {
    return doStep(`remember refresh subscription count on ${hostRef.environmentId}`, (state) => {
      const sim = requireHostSim(state, hostRef);
      sim.rememberedRefreshSubs = sim.refreshHub?.subscriptionCount() ?? 0;
    });
  },

  awaitRefreshSubscription(hostRef: HostRef, minCount?: number): StoryStep {
    return doStep(`await refresh stream subscription on ${hostRef.environmentId}`, (state) => {
      const sim = requireHostSim(state, hostRef);
      if (sim.refreshHub === undefined) {
        throw new Error(`Host '${hostRef.environmentId}' has no refresh stream hub`);
      }
      const targetCount = minCount ?? sim.rememberedRefreshSubs + 1;
      return sim.refreshHub.awaitSubscription(targetCount);
    });
  },

  awaitRefreshesResult(hostRef: HostRef, options?: { readonly client?: string }): StoryStep {
    return doStep(`await refreshes atom on ${hostRef.environmentId}`, (state) => {
      const session = requireClient(state, options?.client);
      return AtomRegistry.getResult(
        session.registry,
        session.atoms.refreshes({ environmentId: hostRef.environmentId, input: {} }),
      ).pipe(Effect.asVoid);
    });
  },

  pushRefresh(hostRef: HostRef, signal: PullRequestRefreshSignalType): StoryStep {
    return doStep(`push refresh signal on ${hostRef.environmentId}`, (state) => {
      const sim = requireHostSim(state, hostRef);
      if (sim.refreshHub === undefined) {
        throw new Error(`Host '${hostRef.environmentId}' has no refresh stream hub`);
      }
      sim.refreshHub.push(signal);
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
          if (sim.refreshHub === undefined) {
            throw new Error(`Host '${hostRef.environmentId}' has no refresh stream hub`);
          }
          const session = requireClient(state, options?.client);
          const refreshesAtom = session.atoms.refreshes({
            environmentId: hostRef.environmentId,
            input: {},
          });
          sim.refreshHub.push(signal);
          yield* awaitAtom(
            session.registry,
            refreshesAtom,
            (result) => AsyncResult.getOrElse(result, () => 0) >= expectedRevision,
          );
          yield* flushRegistry(session.registry);
          for (const name of mountedNames) {
            yield* awaitAtomSettled(session.registry, requireMounted(session, name).atom);
          }
        }),
    );
  },

  awaitLinkedThreadSubscription(hostRef: HostRef, minCount = 1): StoryStep {
    return doStep(
      `await linked-thread refresh subscription #${minCount} on ${hostRef.environmentId}`,
      (state) => {
        const sim = requireHostSim(state, hostRef);
        if (sim.linkedThreadHub === undefined) {
          throw new Error(`Host '${hostRef.environmentId}' has no linked-thread refresh hub`);
        }
        return sim.linkedThreadHub.awaitSubscription(minCount);
      },
    );
  },

  pushLinkedThreadRefresh(hostRef: HostRef, revision: number): StoryStep {
    return doStep(
      `push linked-thread revision ${revision} on ${hostRef.environmentId}`,
      (state) => {
        const sim = requireHostSim(state, hostRef);
        if (sim.linkedThreadHub === undefined) {
          throw new Error(`Host '${hostRef.environmentId}' has no linked-thread refresh hub`);
        }
        sim.linkedThreadHub.push(revision);
      },
    );
  },

  takeLinkedThreadReads(hostRef: HostRef, which: "pr" | "issue" | "both"): StoryStep {
    return doStep(`await linked-thread reads (${which}) on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const sim = requireHostSim(state, hostRef);
        if (which === "pr" || which === "both") {
          yield* Queue.take(sim.prLinkedReads);
        }
        if (which === "issue" || which === "both") {
          yield* Queue.take(sim.issueLinkedReads);
        }
      }),
    );
  },

  useFakeTimers(): StoryStep {
    return doStep("enable fake setTimeout/clearTimeout timers", () =>
      Effect.acquireRelease(
        Effect.sync(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })),
        () => Effect.sync(() => vi.useRealTimers()),
      ).pipe(Effect.asVoid),
    );
  },

  advanceFakeTimers(ms: number): StoryStep {
    return doStep(`advance fake timers by ${ms}ms`, () =>
      Effect.sync(() => {
        vi.advanceTimersByTime(ms);
      }).pipe(Effect.andThen(Effect.yieldNow)),
    );
  },

  resetTraces(): StoryStep {
    return doStep("reset PullRequests traces", (state) => {
      const ctx = getContext(state);
      ctx.trace.calls.length = 0;
      ctx.trace.mutationInputs.length = 0;
      ctx.trace.localIdentityInputs.length = 0;
      ctx.trace.summaryAllowStale.length = 0;
      ctx.trace.identities.length = 0;
      ctx.trace.mutations.length = 0;
      ctx.trace.invalidations.length = 0;
      ctx.trace.alternateContacted = 0;
      ctx.trace.probeCount = 0;
      ctx.trace.originProbeCount = 0;
      for (const sim of ctx.hosts.values()) {
        resetHostReadCounts(sim);
        if (sim.refreshHub !== undefined) {
          sim.refreshHub.subscribedInputs.length = 0;
        }
      }
    });
  },

  resetReads(hostRef?: HostRef): StoryStep {
    return doStep("reset host read counters", (state) => {
      if (hostRef !== undefined) {
        resetHostReadCounts(requireHostSim(state, hostRef));
        return;
      }
      for (const sim of getContext(state).hosts.values()) {
        resetHostReadCounts(sim);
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
      | { readonly failureTag: string },
    options?: { readonly client?: string },
  ): StoryStep {
    return expectStep("last PullRequests operation result", (state) => {
      const session = requireClient(state, options?.client);
      const exit = session.lastResult;
      if (exit === undefined) throw new Error("No recorded PullRequests operation result");
      if (expected === "success") {
        expect(exit._tag).toBe("Success");
        return;
      }
      if (expected === "failure") {
        expect(exit._tag).toBe("Failure");
        return;
      }
      if ("successMatch" in expected) {
        expect(exit._tag).toBe("Success");
        if (Exit.isSuccess(exit)) {
          expect(exit.value).toMatchObject(expected.successMatch);
        }
        return;
      }
      if ("successEqual" in expected) {
        expect(exit).toMatchObject({ _tag: "Success", value: expected.successEqual });
        return;
      }
      if ("failureEqual" in expected) {
        expect(exit._tag).toBe("Failure");
        expect(extractFailure(exit)).toEqual(expected.failureEqual);
        return;
      }
      expect(exit._tag).toBe("Failure");
      expect((extractFailure(exit) as { readonly _tag?: string } | undefined)?._tag).toBe(
        expected.failureTag,
      );
    });
  },

  expectForkOutcomes(
    expected: ReadonlyArray<"Success" | "Failure">,
    options?: { readonly client?: string },
  ): StoryStep {
    return expectStep(`fork outcomes [${expected.join(", ")}]`, (state) => {
      expect(requireClient(state, options?.client).lastForkOutcomes).toEqual(expected);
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
      const { trace } = getContext(state);
      if (checks.calls !== undefined) {
        expect(trace.calls).toEqual(checks.calls);
      }
      if (checks.nonInvalidationCalls !== undefined) {
        expect(trace.calls.filter((call) => !call.endsWith(":invalidate"))).toEqual(
          checks.nonInvalidationCalls,
        );
      }
      if (checks.mutationCalls !== undefined) {
        expect(trace.calls.filter((call) => call.endsWith(":mutation"))).toEqual(
          checks.mutationCalls,
        );
      }
      if (checks.includesCall !== undefined) {
        expect(trace.calls).toContain(checks.includesCall);
      }
      if (checks.localIdentityInputs !== undefined) {
        expect(trace.localIdentityInputs).toEqual(checks.localIdentityInputs);
      }
      if (checks.mutationInputs !== undefined) {
        expect(trace.mutationInputs).toEqual(checks.mutationInputs);
      }
      if (checks.summaryAllowStale !== undefined) {
        expect(trace.summaryAllowStale).toEqual(checks.summaryAllowStale);
      }
      if (checks.alternateContacted !== undefined) {
        expect(trace.alternateContacted).toBe(checks.alternateContacted);
      }
      if (checks.probeCount !== undefined) {
        expect(trace.probeCount).toBe(checks.probeCount);
      }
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
    checks: {
      readonly readLog?: ReadonlyArray<string>;
      readonly totalReads?: number;
      readonly detail?: number;
      readonly detailByNumber?: Readonly<Record<number, number>>;
      readonly crossDetail?: number;
      readonly activity?: number;
      readonly listByProject?: Readonly<Record<string, number>>;
      readonly listStats?: number;
      readonly stack?: number;
      readonly preview?: number;
      readonly summary?: number;
      readonly refreshSubscriptions?: number;
      readonly refreshSubscribedInputs?: ReadonlyArray<unknown>;
      readonly linkedThreadSubscriptions?: number;
    },
  ): StoryStep {
    return expectStep(`host ${hostRef.environmentId} read & stream counts`, (state) => {
      const sim = requireHostSim(state, hostRef);
      if (checks.readLog !== undefined) expect(sim.readLog).toEqual(checks.readLog);
      if (checks.totalReads !== undefined) expect(sim.counts.totalReads).toBe(checks.totalReads);
      if (checks.detail !== undefined) expect(sim.counts.detail).toBe(checks.detail);
      if (checks.detailByNumber !== undefined) {
        for (const [num, expected] of Object.entries(checks.detailByNumber)) {
          expect(sim.counts.detailByNumber.get(Number(num)) ?? 0).toBe(expected);
        }
      }
      if (checks.crossDetail !== undefined) expect(sim.counts.crossDetail).toBe(checks.crossDetail);
      if (checks.activity !== undefined) expect(sim.counts.activity).toBe(checks.activity);
      if (checks.listByProject !== undefined) {
        for (const [projectId, expected] of Object.entries(checks.listByProject)) {
          expect(sim.counts.listByProject.get(projectId) ?? 0).toBe(expected);
        }
      }
      if (checks.listStats !== undefined) expect(sim.counts.listStats).toBe(checks.listStats);
      if (checks.stack !== undefined) expect(sim.counts.stack).toBe(checks.stack);
      if (checks.preview !== undefined) expect(sim.counts.preview).toBe(checks.preview);
      if (checks.summary !== undefined) expect(sim.counts.summary).toBe(checks.summary);
      if (checks.refreshSubscriptions !== undefined) {
        expect(sim.refreshHub?.subscriptionCount()).toBe(checks.refreshSubscriptions);
      }
      if (checks.refreshSubscribedInputs !== undefined) {
        expect(sim.refreshHub?.subscribedInputs).toEqual(checks.refreshSubscribedInputs);
      }
      if (checks.linkedThreadSubscriptions !== undefined) {
        expect(sim.linkedThreadHub?.subscriptionCount()).toBe(checks.linkedThreadSubscriptions);
      }
    });
  },

  expectNoLinkedThreadReads(hostRef: HostRef): StoryStep {
    return expectStep(`no pending linked-thread reads on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const sim = requireHostSim(state, hostRef);
        expect(yield* Queue.size(sim.prLinkedReads)).toBe(0);
        expect(yield* Queue.size(sim.issueLinkedReads)).toBe(0);
      }),
    );
  },

  expectReportedState(hostRef: HostRef, expected: unknown): StoryStep {
    return expectStep(`reported PR state on ${hostRef.environmentId}`, (state) =>
      Effect.gen(function* () {
        const sim = requireHostSim(state, hostRef);
        expect(yield* Queue.take(sim.reportedStates)).toEqual(expected);
      }),
    );
  },

  expectUnsupportedReason(hostRef: HostRef): StoryStep {
    return expectStep(`${hostRef.environmentId} has unsupportedReason`, (state) =>
      Effect.gen(function* () {
        const entries = yield* SubscriptionRef.get(state.registry().entries);
        expect(entries.get(hostRef.environmentId)?.unsupportedReason).toBeDefined();
      }),
    );
  },

  expectAtom(
    name: string,
    expected: Record<string, unknown>,
    options?: { readonly client?: string; readonly raw?: boolean },
  ): StoryStep {
    return expectStep(`atom '${name}' matches expected state`, (state) => {
      const session = requireClient(state, options?.client);
      const entry = requireMounted(session, name);
      if (options?.raw === true) {
        expect(session.registry.get(entry.atom)).toMatchObject(expected);
        return;
      }
      expect(valueOf(session.registry, entry.atom)).toMatchObject(expected);
    });
  },

  expectAtoms(
    names: ReadonlyArray<string>,
    expected: Record<string, unknown>,
    options?: { readonly client?: string },
  ): StoryStep {
    return expectStep(`atoms [${names.join(", ")}] match expected state`, (state) => {
      const session = requireClient(state, options?.client);
      for (const name of names) {
        expect(valueOf(session.registry, requireMounted(session, name).atom)).toMatchObject(
          expected,
        );
      }
    });
  },

  expectAtomAbsentProperties(
    name: string,
    properties: ReadonlyArray<string>,
    options?: { readonly client?: string },
  ): StoryStep {
    return expectStep(`atom '${name}' omits [${properties.join(", ")}]`, (state) => {
      const session = requireClient(state, options?.client);
      const value = valueOf(session.registry, requireMounted(session, name).atom);
      for (const property of properties) {
        expect(value).not.toHaveProperty(property);
      }
    });
  },

  expectListEntries(
    name: string,
    expected: ReadonlyArray<Record<string, unknown>> | { readonly length: number },
    options?: { readonly client?: string },
  ): StoryStep {
    return expectStep(`list '${name}' entries`, (state) => {
      const session = requireClient(state, options?.client);
      const entries = (
        valueOf(session.registry, requireMounted(session, name).atom) as PullRequestListResult
      ).entries;
      if ("length" in expected && !Array.isArray(expected)) {
        expect(entries).toHaveLength(expected.length);
        return;
      }
      if (expected.length === 0) {
        expect(entries).toEqual([]);
        return;
      }
      expect(entries).toMatchObject(expected);
    });
  },

  expectHeldHostAnswerEntries(
    listName: string,
    hostRef: HostRef,
    listInput: PullRequestListInput,
    reference: PullRequestRef,
    expected: ReadonlyArray<Record<string, unknown>>,
    options?: { readonly client?: string },
  ): StoryStep {
    return expectStep(`held entries for '${listName}'`, (state) => {
      const session = requireClient(state, options?.client);
      const listAtom = requireMounted(session, listName).atom as Atom.Atom<
        AsyncResult.AsyncResult<PullRequestListResult, unknown>
      >;
      const held = valueOf(session.registry, pullRequestHostAnswer(listAtom)).entries;
      const shown = editHeldPullRequestListEntries(listInput, held, () =>
        session.registry.get(pullRequestPendingEditsFor(hostRef.environmentId, reference)),
      );
      if (expected.length === 0) {
        expect(shown).toEqual([]);
      } else {
        expect(shown).toMatchObject(expected);
      }
    });
  },

  expectSummaryPendingEditTitle(
    hostRef: HostRef,
    reference: PullRequestRef,
    expectedTitle: string,
    options?: { readonly client?: string },
  ): StoryStep {
    return expectStep(`pending summary title edit is '${expectedTitle}'`, (state) => {
      const session = requireClient(state, options?.client);
      const edited = applyPullRequestSummaryEdits(
        reference,
        { ...ACTION_REPLY, title: session.observedTitle },
        session.registry.get(pullRequestPendingEditsAtom(hostRef.environmentId)),
      );
      expect(edited?.title).toBe(expectedTitle);
    });
  },

  expectObservedTitle(expectedTitle: string, options?: { readonly client?: string }): StoryStep {
    return expectStep(`observed detail title is '${expectedTitle}'`, (state) => {
      expect(requireClient(state, options?.client).observedTitle).toBe(expectedTitle);
    });
  },

  expectHeldEntries(
    expected: ReadonlyArray<Record<string, unknown>>,
    options?: { readonly client?: string },
  ): StoryStep {
    return expectStep("held list entries match expected state", (state) => {
      expect(requireClient(state, options?.client).heldEntries).toMatchObject(expected);
    });
  },

  expectRetainedEntries(
    name: string,
    expected: ReadonlyArray<Record<string, unknown>>,
    options?: { readonly client?: string },
  ): StoryStep {
    return expectStep(`retained list '${name}' entries`, (state) => {
      const session = requireClient(state, options?.client);
      const entries = valueOf(
        session.registry,
        requireMounted(session, name).atom,
      ) as ReadonlyArray<PullRequestListEntry>;
      expect(entries).toMatchObject(expected);
    });
  },

  expectCandidateApplied(
    name: string,
    expected: ReadonlyArray<boolean>,
    options?: { readonly client?: string },
  ): StoryStep {
    return expectStep(`label candidate applied flags [${expected.join(", ")}]`, (state) => {
      const session = requireClient(state, options?.client);
      const value = valueOf(
        session.registry,
        requireMounted(session, name).atom,
      ) as PullRequestLabelCandidateList;
      expect(value.candidates.map((candidate) => candidate.isApplied)).toEqual(expected);
    });
  },

  expectStackAnswered(
    name: string,
    expected: boolean,
    options?: { readonly client?: string },
  ): StoryStep {
    return expectStep(`stack '${name}' answered=${String(expected)}`, (state) => {
      const session = requireClient(state, options?.client);
      const entry = requireMounted(session, name);
      if (entry.answeredAtom === undefined) {
        throw new Error(`Mounted atom '${name}' is not a stack atom`);
      }
      expect(session.registry.get(entry.answeredAtom)).toBe(expected);
    });
  },

  expectActionReplies(
    expected: ReadonlyArray<{ readonly target: unknown; readonly reply: PullRequestSummary }>,
    options?: { readonly client?: string },
  ): StoryStep {
    return expectStep("recorded actionReply callbacks", (state) => {
      expect(requireClient(state, options?.client).actionReplies).toEqual(expected);
    });
  },

  expectListAnswersContain(
    expectedEntry: Record<string, unknown>,
    options?: { readonly client?: string },
  ): StoryStep {
    return expectStep("recorded list answer callbacks", (state) => {
      expect(requireClient(state, options?.client).listAnswers).toContainEqual([
        expect.objectContaining(expectedEntry),
      ]);
    });
  },

  expectPersistedQueryCache(
    hostRef: HostRef,
    keyPrefix: string,
    input: unknown,
    expected: Record<string, unknown>,
  ): StoryStep {
    return expectStep(`persisted query cache for ${keyPrefix}`, (state) => {
      const key = queryPersistenceKey(keyPrefix, input);
      expect(
        decodeJsonUnknown(
          state.storage.queryCache.get(`${hostRef.environmentId}::${key}`) ?? "null",
        ),
      ).toMatchObject(expected);
    });
  },

  expectQueryCacheExcludes(substring: string): StoryStep {
    return expectStep(`persisted query cache excludes ${substring}`, (state) => {
      expect(
        [...state.storage.queryCache.values()].some((payload) => payload.includes(substring)),
      ).toBe(false);
    });
  },
};
