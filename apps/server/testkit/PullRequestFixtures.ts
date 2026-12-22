import type {
  ModelSelection,
  OrchestrationV2ThreadShell,
  ProjectId,
  RuntimeMode,
  ThreadId,
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as BackgroundPolicy from "../src/background/BackgroundPolicy.ts";
import * as GitManager from "../src/git/GitManager.ts";
import * as RepositoryIdentityResolver from "../src/project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../src/pullRequest/PullRequestService.ts";

export interface PullRequestTestThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: OrchestrationV2ThreadShell["interactionMode"];
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly projectWorkspaceRoot?: OrchestrationV2ThreadShell["projectWorkspaceRoot"];
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
  readonly linkedPullRequest?: ThreadLinkedPullRequest | null;
  readonly branchPullRequest?: ThreadLinkedPullRequest | null;
  readonly latestUserMessageAt: string | null;
  readonly lineage?: OrchestrationV2ThreadShell["lineage"];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
  readonly settledOverride: OrchestrationV2ThreadShell["settledOverride"];
  readonly settledAt: string | null;
}

export function v2PullRequestThread(thread: PullRequestTestThread): OrchestrationV2ThreadShell {
  return {
    id: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    providerInstanceId: thread.modelSelection.instanceId,
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    ...(thread.projectWorkspaceRoot === undefined
      ? {}
      : { projectWorkspaceRoot: thread.projectWorkspaceRoot }),
    pullRequests: thread.pullRequests,
    linkedPullRequest: thread.linkedPullRequest,
    branchPullRequest: thread.branchPullRequest,
    createdBy: "user",
    creationSource: "web",
    activeProviderThreadId: null,
    lineage: thread.lineage ?? {
      rootThreadId: thread.id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: thread.latestUserMessageAt
      ? DateTime.makeUnsafe(thread.latestUserMessageAt)
      : null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: DateTime.makeUnsafe(thread.createdAt),
    updatedAt: DateTime.makeUnsafe(thread.updatedAt),
    archivedAt: thread.archivedAt ? DateTime.makeUnsafe(thread.archivedAt) : null,
    settledOverride: thread.settledOverride,
    settledAt: thread.settledAt ? DateTime.makeUnsafe(thread.settledAt) : null,
    deletedAt: null,
  };
}

const unused = (name: string) => () => Effect.die(new Error(`Unexpected call to ${name}`));

export function gitManagerTestLayer(
  overrides: Partial<GitManager.GitManager["Service"]> = {},
): Layer.Layer<GitManager.GitManager> {
  return Layer.succeed(GitManager.GitManager, {
    createWorktree: unused("GitManager.createWorktree"),
    updateWorktreeSubmodules: () => Effect.void,
    status: unused("GitManager.status"),
    listRefs: unused("GitManager.listRefs"),
    localStatus: unused("GitManager.localStatus"),
    remoteStatus: unused("GitManager.remoteStatus"),
    branchPullRequest: () => Effect.succeed(null),
    commitPullRequest: () => Effect.succeed(null),
    checkedOutPullRequest: () => Effect.succeed(false),
    pullRequestDetail: unused("GitManager.pullRequestDetail"),
    pullRequestRead: unused("GitManager.pullRequestRead"),
    invalidateLocalStatus: () => Effect.void,
    invalidateRemoteStatus: () => Effect.void,
    invalidateStatus: () => Effect.void,
    resolvePullRequest: unused("GitManager.resolvePullRequest"),
    preparePullRequestThread: unused("GitManager.preparePullRequestThread"),
    runStackedAction: unused("GitManager.runStackedAction"),
    createPullRequest: unused("GitManager.createPullRequest"),
    subscribePullRequestStateChanges: Effect.succeed(Stream.empty),
    ...overrides,
  });
}

export function pullRequestServiceTestLayer(
  overrides: Partial<PullRequestService.PullRequestService["Service"]> = {},
): Layer.Layer<PullRequestService.PullRequestService> {
  return Layer.succeed(PullRequestService.PullRequestService, {
    list: unused("PullRequestService.list"),
    listStats: unused("PullRequestService.listStats"),
    filterOptions: unused("PullRequestService.filterOptions"),
    routing: unused("PullRequestService.routing"),
    routingIdentity: unused("PullRequestService.routingIdentity"),
    withRoutingCredential: (_input, operation) => operation,
    summary: unused("PullRequestService.summary"),
    batchesReads: () => Effect.succeed(true),
    mergeLandsStack: () => Effect.succeed(false),
    stack: () => Effect.succeed(null),
    linkStack: () => Effect.succeed(null),
    subscribeMerges: Effect.succeed(Stream.empty),
    subscribeStateChanges: Effect.succeed(Stream.empty),
    reportState: () => Effect.void,
    subscribeRefreshes: Stream.empty,
    subscribeRefreshEvents: Stream.empty,
    subscribeLinkedThreadRefreshes: Stream.empty,
    notifyLinkedThreadsChanged: Effect.void,
    refreshAfterTurn: () => Effect.void,
    withSharedProjectReads: (effect) => effect,
    detail: unused("PullRequestService.detail"),
    preview: unused("PullRequestService.preview"),
    checks: unused("PullRequestService.checks"),
    watchFingerprint: unused("PullRequestService.watchFingerprint"),
    activity: unused("PullRequestService.activity"),
    changes: () => Stream.empty,
    servesProject: () => Effect.succeed(false),
    addressedProject: () => Effect.undefined,
    threadComments: unused("PullRequestService.threadComments"),
    diff: unused("PullRequestService.diff"),
    diffFileContents: unused("PullRequestService.diffFileContents"),
    filesViewed: unused("PullRequestService.filesViewed"),
    setFilesViewed: unused("PullRequestService.setFilesViewed"),
    changeBreakdown: unused("PullRequestService.changeBreakdown"),
    runAction: unused("PullRequestService.runAction"),
    checkLogs: unused("PullRequestService.checkLogs"),
    rerunChecks: unused("PullRequestService.rerunChecks"),
    update: unused("PullRequestService.update"),
    comment: unused("PullRequestService.comment"),
    updateComment: unused("PullRequestService.updateComment"),
    submitReview: unused("PullRequestService.submitReview"),
    replyToThread: unused("PullRequestService.replyToThread"),
    setThreadResolution: unused("PullRequestService.setThreadResolution"),
    setReaction: unused("PullRequestService.setReaction"),
    reviewerCandidates: unused("PullRequestService.reviewerCandidates"),
    requestReviewers: unused("PullRequestService.requestReviewers"),
    assignDefaultReviewers: unused("PullRequestService.assignDefaultReviewers"),
    maybeAutoAssignDefaultReviewers: () => Effect.succeed(false),
    listRepositoryReviewers: unused("PullRequestService.listRepositoryReviewers"),
    syncRepositoryReviewers: unused("PullRequestService.syncRepositoryReviewers"),
    updateRepositoryReviewers: unused("PullRequestService.updateRepositoryReviewers"),
    deleteRepositoryReviewers: unused("PullRequestService.deleteRepositoryReviewers"),
    labelCandidates: unused("PullRequestService.labelCandidates"),
    setLabels: unused("PullRequestService.setLabels"),
    invalidate: () => Effect.void,
    ...overrides,
  });
}

export function repositoryIdentityResolverTestLayer(
  resolve: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]["resolve"] = () =>
    Effect.succeed(null),
): Layer.Layer<RepositoryIdentityResolver.RepositoryIdentityResolver> {
  return Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, { resolve });
}

export function backgroundPolicyTestLayer(
  overrides: Partial<BackgroundPolicy.BackgroundPolicy["Service"]> = {},
): Layer.Layer<BackgroundPolicy.BackgroundPolicy> {
  return Layer.succeed(BackgroundPolicy.BackgroundPolicy, {
    reportClientActivity: () => Effect.void,
    removeRpcClient: () => Effect.void,
    snapshot: Effect.die(new Error("Unexpected call to BackgroundPolicy.snapshot")),
    shouldRunScopeWork: () => Effect.succeed(true),
    shouldRunOpportunisticWork: Effect.succeed(true),
    shouldRunHostWork: Effect.succeed(true),
    ...overrides,
  });
}
