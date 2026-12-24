import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { evaluatePullRequestWatch } from "../../../../apps/server/src/orchestration-v2/pullRequestWatch.ts";

const watchCapabilities: Parameters<typeof evaluatePullRequestWatch>[1]["capabilities"] = {
  diff: true,
  comment: true,
  actions: [],
  mergeMethods: [],
  search: false,
  review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
  reviewers: { request: false, listCandidates: false },
  checksAlwaysReport: true,
};

import {
  buildReviewSubmission,
  referenceSearchQuery,
  toRepositoryReferences,
  toPullRequestWatchFingerprint,
  toPullRequestCheckContextsPage,
  pullRequestChecksFromContexts,
  decodePullRequestFilesJson,
  decodePullRequestStacksJson,
  LenientPullRequestList,
  reviewThreadConversation,
  toPullRequestActivityPage,
  toPullRequestCore,
  toPullRequestRows,
  toReviewerCandidates,
  toReviewThreadCommentsPage,
  toReviewThreadPage,
  toViewerPermissions,
  toHeadWorkflowRuns,
} from "./gitHubPullRequestJson.ts";
import { PullRequestWatchFingerprint } from "./pullRequestBatches.graphql.ts";
import {
  PullRequestActivity,
  PullRequestCore,
  PullRequestCheckContexts,
  ReviewerCandidates,
  ViewerPermissions,
} from "./pullRequestReads.graphql.ts";
import {
  ConversationThreadComments,
  PullRequestConversation,
  ReviewThreadComments,
  ReviewThreadPages,
  ReviewThreads,
} from "./pullRequestReviews.graphql.ts";

const through =
  <S extends Schema.Codec<unknown, unknown>, A>(schema: S, map: (result: S["Type"]) => A | null) =>
  (raw: string): Result.Result<A, unknown> => {
    const decoded = Schema.decodeUnknownResult(schema)(
      (JSON.parse(raw) as { readonly data: unknown }).data,
    );
    if (Result.isFailure(decoded)) return Result.fail(decoded.failure);
    const mapped = map(decoded.success);
    return mapped === null ? Result.fail("not found") : Result.succeed(mapped);
  };

const user = (login: string, fields: Record<string, unknown> = {}) => ({
  __typename: "User",
  login,
  ...fields,
});

const row = (fields: Record<string, unknown>) => ({
  id: "PR_1",
  number: 1,
  title: "Add the pull requests page",
  url: "https://github.com/pingdotgg/t3code/pull/1",
  author: null,
  headRefName: "feat/page",
  baseRefName: "main",
  state: "OPEN",
  isDraft: false,
  mergeable: "UNKNOWN",
  reviewDecision: null,
  latestOpinionatedReviews: { nodes: [] },
  latestReviews: { nodes: [] },
  createdAt: "2026-07-01T00:00:00Z",
  updatedAt: "2026-07-02T00:00:00Z",
  mergedAt: null,
  repository: { nameWithOwner: "pingdotgg/t3code" },
  reviewRequests: { nodes: [] },
  labels: { nodes: [] },
  commits: { nodes: [] },
  ...fields,
});

const listPage = (page: ReturnType<typeof toPullRequestRows>) => ({
  items: page.rows.map((row) => ({
    ...row.item,
    ...(row.repository === null ? {} : { repository: row.repository }),
  })),
  rawCount: page.rawCount,
});
const decodePullRequestListJson = through(LenientPullRequestList.result, (result) =>
  listPage(toPullRequestRows(result.repository?.pullRequests)),
);
const decodePullRequestActivityJson = through(
  PullRequestActivity.result,
  toPullRequestActivityPage,
);
const decodePullRequestCoreJson = through(PullRequestCore.result, toPullRequestCore);
const decodePullRequestCheckContextsJson = through(
  PullRequestCheckContexts.result,
  toPullRequestCheckContextsPage,
);
/**
 * Fills in what every review read answers with, so each fixture below says only what it is about:
 * a page with no more after it, an actor typed as a person, no reactions, no edits.
 */
// Fixtures are loose JSON on purpose: each one writes only the fields its test is about.
type Json = Record<string, any>;
const LAST_PAGE = { hasNextPage: false, endCursor: null };
const nodesIn = (connection: Json | null | undefined): ReadonlyArray<Json> =>
  connection?.["nodes"] ?? [];
const actor = (raw: Json | null | undefined) =>
  raw === null || raw === undefined ? null : { __typename: "User", avatarUrl: "", ...raw };
const reactionGroups = (groups: ReadonlyArray<Json> | undefined) =>
  (groups ?? []).map(({ reactors, ...group }) => ({
    viewerHasReacted: false,
    ...group,
    reactors: { totalCount: 0, ...reactors },
    named: { nodes: nodesIn(reactors).map((node) => ({ __typename: "User", ...node })) },
  }));
const remark = ({ author, reactionGroups: groups, ...raw }: Json) => ({
  body: "",
  lastEditedAt: null,
  isMinimized: false,
  url: "https://github.com/acme/web/pull/1#discussion",
  pullRequestReview: null,
  ...raw,
  author: actor(author),
  reactionGroups: reactionGroups(groups),
});
const threadCommentsOf = ({ nodes, ...connection }: Json) => ({
  totalCount: (nodes ?? []).length,
  pageInfo: LAST_PAGE,
  ...connection,
  nodes: (nodes ?? []).map(remark),
});
const requestedReviewer = (raw: Json | null) =>
  raw === null
    ? null
    : "login" in raw
      ? { name: null, ...actor(raw) }
      : { __typename: "Team", ...raw };
const withReviewDefaults = (raw: string): string => {
  const { data } = JSON.parse(raw) as { data: Json };
  const pr = data["repository"]?.["pullRequest"];
  if (pr?.["reviewThreads"] !== undefined) {
    const {
      reviewThreads,
      author,
      reactionGroups: groups,
      comments,
      reviews,
      reviewRequests,
      latestReviews,
      ...rest
    } = pr;
    data["repository"]["pullRequest"] = {
      viewerCanUpdate: true,
      viewerDidAuthor: false,
      reviewDismissals: { pageInfo: LAST_PAGE, nodes: [] },
      ...rest,
      author: actor(author),
      reactionGroups: reactionGroups(groups),
      comments: { nodes: nodesIn(comments).map(remark) },
      reviews: { nodes: nodesIn(reviews).map(remark) },
      reviewRequests: {
        nodes: nodesIn(reviewRequests).map((node) => ({
          requestedReviewer: requestedReviewer(node["requestedReviewer"]),
        })),
      },
      latestReviews: {
        nodes: nodesIn(latestReviews).map((node) => ({
          state: "COMMENTED",
          isMinimized: false,
          ...node,
          author: actor(node["author"]),
        })),
      },
      reviewThreads: {
        totalCount: nodesIn(reviewThreads).length,
        pageInfo: LAST_PAGE,
        ...reviewThreads,
        nodes: nodesIn(reviewThreads).map((thread) => ({
          isResolved: false,
          isOutdated: false,
          line: null,
          diffSide: "RIGHT",
          ...thread,
          comments: threadCommentsOf(thread["comments"]),
        })),
      },
    };
  }
  if (data["node"] !== undefined && data["node"] !== null) {
    data["node"] = {
      __typename: "PullRequestReviewThread",
      ...data["node"],
      comments: threadCommentsOf(data["node"]["comments"]),
    };
  }
  data["viewer"] ??= { login: "viewer" };
  return JSON.stringify({ data });
};
const decodeReviewThreadsJson = (raw: string) =>
  through(ReviewThreads.result, toReviewThreadPage)(withReviewDefaults(raw));
const decodeReviewThreadCommentsJson = (raw: string) =>
  through(ReviewThreadComments.result, toReviewThreadCommentsPage)(withReviewDefaults(raw));
const decodeViewerPermissionsJson = through(ViewerPermissions.result, toViewerPermissions);
const decodeReviewerCandidatesJson = through(ReviewerCandidates.result, toReviewerCandidates);

function listJson(entries: ReadonlyArray<Record<string, unknown>>): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequests: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: entries.map(({ reviewRequests, latestReviews, checks, ...entry }) =>
            row({
              ...(reviewRequests === undefined
                ? {}
                : {
                    reviewRequests: {
                      nodes: (reviewRequests as ReadonlyArray<unknown>).map(
                        (requestedReviewer) => ({
                          requestedReviewer,
                        }),
                      ),
                    },
                  }),
              ...(latestReviews === undefined
                ? {}
                : {
                    latestReviews: {
                      nodes: (latestReviews as ReadonlyArray<Json>).map((review) => ({
                        isMinimized: false,
                        ...review,
                      })),
                    },
                  }),
              ...(checks === undefined
                ? {}
                : { commits: { nodes: [{ commit: { statusCheckRollup: { state: checks } } }] } }),
              ...entry,
            }),
          ),
        },
      },
    },
  });
}

function expectSuccess<A>(result: Result.Result<A, unknown>): A {
  expect(Result.isSuccess(result)).toBe(true);
  if (!Result.isSuccess(result)) throw new Error("expected a successful decode");
  return result.success;
}

describe("pull request list decoding", () => {
  it("takes the verdict from the latest reviews when GitHub summarizes none, as for a bot's approval", () => {
    const batch = expectSuccess(
      decodePullRequestListJson(
        listJson([
          {
            reviewDecision: null,
            latestReviews: [{ author: user("macroscopeapp"), state: "APPROVED" }],
          },
          {
            reviewDecision: "REVIEW_REQUIRED",
            latestReviews: [
              { author: user("octocat"), state: "APPROVED" },
              { author: user("hubot"), state: "CHANGES_REQUESTED" },
            ],
          },
          {
            reviewDecision: "APPROVED",
            latestReviews: [{ author: user("hubot"), state: "CHANGES_REQUESTED" }],
          },
          {
            reviewDecision: null,
            latestReviews: [{ author: user("octocat"), state: "COMMENTED" }],
          },
          {
            reviewDecision: null,
            latestReviews: [
              { author: user("octocat"), state: "APPROVED" },
              { author: user("drive-by"), state: "CHANGES_REQUESTED", isMinimized: true },
            ],
          },
          {
            reviewDecision: null,
            latestReviews: [{ author: user("macroscopeapp"), state: "COMMENTED" }],
            latestOpinionatedReviews: {
              nodes: [{ state: "APPROVED", isMinimized: false }],
            },
          },
        ]),
      ),
    );
    expect(batch.items.map((entry) => entry.reviewDecision)).toEqual([
      "approved",
      "changes-requested",
      "approved",
      null,
      "approved",
      "approved",
    ]);
  });

  it("skips malformed entries but still counts them, so paging does not stop early", () => {
    const batch = expectSuccess(
      decodePullRequestListJson(listJson([{}, { number: "not-a-number" }])),
    );
    expect(batch.items).toHaveLength(1);
    expect(batch.rawCount).toBe(2);
  });
});

describe("pull request detail decoding", () => {
  const check = (fields: Record<string, unknown>) =>
    fields["__typename"] === "StatusContext"
      ? {
          context: "",
          state: "PENDING",
          targetUrl: null,
          createdAt: "2026-07-01T00:00:00Z",
          description: null,
          ...fields,
        }
      : {
          __typename: "CheckRun",
          name: "",
          status: "COMPLETED",
          conclusion: null,
          startedAt: null,
          completedAt: null,
          detailsUrl: null,
          checkSuite: { workflowRun: null },
          ...fields,
        };
  const inWorkflow = ({
    workflowName,
    workflowId = `W_kwDORLtfbc4${String(workflowName)}`,
    event = "pull_request",
    runNumber = 95380,
    ...fields
  }: Record<string, unknown>) =>
    check({
      ...fields,
      checkSuite: {
        workflowRun: { event, runNumber, workflow: { id: workflowId, name: workflowName } },
      },
    });

  const coreJson = (
    rollup: ReadonlyArray<Record<string, unknown>>,
    pullRequest: Record<string, unknown> = {},
  ) =>
    JSON.stringify({
      data: {
        repository: {
          mergeCommitAllowed: true,
          squashMergeAllowed: true,
          rebaseMergeAllowed: true,
          autoMergeAllowed: true,
          viewerPermission: "WRITE",
          pullRequest: {
            number: 7,
            title: "Detail",
            url: "https://github.com/pingdotgg/t3code/pull/7",
            body: "Body",
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
            mergeStateStatus: "BLOCKED",
            reviewDecision: null,
            additions: 0,
            deletions: 0,
            changedFiles: 0,
            createdAt: "2026-07-01T00:00:00Z",
            updatedAt: "2026-07-05T00:00:00Z",
            mergedAt: null,
            mergeCommit: null,
            mergedBy: null,
            closedAt: null,
            headRefName: "feat/detail",
            baseRefName: "main",
            headRefOid: "abc123",
            isCrossRepository: false,
            maintainerCanModify: true,
            headRepositoryOwner: null,
            headRepository: null,
            headRef: null,
            author: null,
            autoMergeRequest: null,
            isInMergeQueue: false,
            mergeQueueEntry: null,
            viewerCanUpdate: true,
            viewerDidAuthor: false,
            viewerCanUpdateBranch: false,
            baseRef: null,
            reviewRequests: { nodes: [] },
            labels: { nodes: [] },
            commits: {
              nodes: [
                {
                  commit: {
                    statusCheckRollup: {
                      state: "SUCCESS",
                      contexts: {
                        nodes: rollup,
                        pageInfo: { hasNextPage: false, endCursor: null },
                      },
                    },
                  },
                },
              ],
            },
            ...pullRequest,
          },
        },
      },
    });
  const detailOf = (
    rollup: ReadonlyArray<Record<string, unknown>>,
    pullRequest?: Record<string, unknown>,
  ) => expectSuccess(decodePullRequestCoreJson(coreJson(rollup, pullRequest)));

  it.each([
    [{}, true],
    [{ headRepositoryOwner: { __typename: "Organization", login: "team" } }, false],
  ])(
    "reads maintainer edits and lets only the author of an open personal fork change them: %j",
    (overrides, allowed) => {
      const detail = detailOf([], {
        maintainerCanModify: false,
        isCrossRepository: true,
        viewerDidAuthor: true,
        headRepositoryOwner: { __typename: "User", login: "octocat" },
        headRepository: { nameWithOwner: "octocat/t3code", viewerPermission: "ADMIN" },
        headRef: { id: "REF_7" },
        ...overrides,
      });
      expect(detail.maintainerCanModify).toBe(false);
      expect(detail.canEditMaintainerEdits).toBe(allowed);
    },
  );

  const detailJson = JSON.stringify({
    comments: [{ id: "c1", body: "second", createdAt: "2026-07-04T00:00:00Z" }],
    reviews: [
      { id: "r1", body: "first", state: "CHANGES_REQUESTED", submittedAt: "2026-07-03T00:00:00Z" },
      { id: "r2", body: "   ", state: "APPROVED", submittedAt: "2026-07-06T00:00:00Z" },
    ],
    commits: [
      {
        oid: "abc1234",
        messageHeadline: "Ship the timeline",
        committedDate: "2026-07-05T00:00:00Z",
        authors: [{ login: "octocat", name: "Octo Cat" }, { name: "Pair Author" }],
      },
    ],
  });

  const activityJson = (raw: Record<string, unknown>) =>
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            author: null,
            comments: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: ((raw["comments"] ?? []) as ReadonlyArray<Record<string, unknown>>).map(
                (comment) => ({
                  lastEditedAt: null,
                  url: "https://github.com/c",
                  isMinimized: false,
                  author: null,
                  ...comment,
                }),
              ),
            },
            reviews: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: ((raw["reviews"] ?? []) as ReadonlyArray<Record<string, unknown>>).map(
                (review) => ({
                  lastEditedAt: null,
                  url: "https://github.com/r",
                  isMinimized: false,
                  author: null,
                  submittedAt: null,
                  ...review,
                }),
              ),
            },
            commits: {
              nodes: ((raw["commits"] ?? []) as ReadonlyArray<Record<string, unknown>>).map(
                ({ authors, ...commit }) => ({
                  commit: {
                    id: "commit-id",
                    parents: { totalCount: 1 },
                    ...commit,
                    authors: {
                      nodes: ((authors ?? []) as ReadonlyArray<Record<string, unknown>>).map(
                        ({ login, ...author }) => ({
                          name: null,
                          avatarUrl: "https://avatars/a",
                          ...author,
                          user: login === undefined ? null : { login },
                        }),
                      ),
                    },
                  },
                }),
              ),
            },
          },
        },
      },
    });
  const activity = (raw: Record<string, unknown>) =>
    Result.map(decodePullRequestActivityJson(activityJson(raw)), (page) => ({
      comments: page.remarks.toSorted((left, right) =>
        left.createdAt.localeCompare(right.createdAt),
      ),
      commits: page.commits ?? [],
    }));

  it("keeps a workflow waiting for approval out of the passing state", () => {
    const detail = detailOf([
      check({ name: "build", status: "COMPLETED", conclusion: "SUCCESS" }),
      check({ name: "contributor tests", status: "COMPLETED", conclusion: "ACTION_REQUIRED" }),
      check({
        name: "deploy after review",
        status: "WAITING",
        pendingDeploymentRequest: { reviewers: { totalCount: 1 } },
      }),
      check({
        name: "deploy after timer",
        status: "WAITING",
        pendingDeploymentRequest: { reviewers: { totalCount: 0 } },
      }),
    ]);

    expect(detail.checks.map((check) => check.status)).toEqual([
      "success",
      "action-required",
      "action-required",
      "pending",
    ]);
    expect(detail.checksState).toBe("pending");
  });

  it.each([
    { source: "detail", last: "newer" },
    { source: "contexts", last: "newer" },
    { source: "detail", last: "older" },
    { source: "contexts", last: "older" },
  ])(
    "keeps overlapping CI pending until the last run finishes: $source, $last",
    ({ source, last }) => {
      const older = {
        __typename: "CheckRun",
        name: "ios",
        workflowName: "CI",
        checkSuite: {
          workflowRun: {
            event: "pull_request",
            runNumber: 1,
            workflow: { id: "W_ci", name: "CI" },
          },
        },
        status: "COMPLETED",
        conclusion: "SUCCESS",
        startedAt: "2026-10-10T10:07:24Z",
        completedAt: "2026-10-10T10:19:48Z",
      };
      const newer = {
        ...older,
        status: "IN_PROGRESS",
        conclusion: "",
        startedAt: last === "older" ? "2026-10-10T10:06:00Z" : "2026-10-10T10:08:37Z",
        completedAt: "0001-01-01T00:00:00Z",
      };
      const decode = (checks: ReadonlyArray<typeof older>) => {
        if (source === "detail") {
          return detailOf(checks.map(check));
        }
        const page = expectSuccess(
          decodePullRequestCheckContextsJson(
            JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    state: "OPEN",
                    headRefOid: "head",
                    commits: {
                      nodes: [
                        {
                          commit: {
                            statusCheckRollup: {
                              state: "PENDING",
                              contexts: {
                                nodes: checks.map(check),
                                pageInfo: { hasNextPage: false, endCursor: null },
                              },
                            },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            }),
          ),
        );
        return pullRequestChecksFromContexts(page.contexts);
      };
      for (const checks of [
        [newer, older],
        [older, newer],
      ]) {
        const pending = decode(checks);
        expect(pending.checks.some((check) => check.status === "pending")).toBe(true);
        expect(pending.checksState).toBe("pending");
      }
      const finished = decode([
        {
          ...newer,
          status: "COMPLETED",
          conclusion: "SUCCESS",
          completedAt: "2026-10-10T10:25:00Z",
        },
        older,
      ]);
      expect(finished.checks.map((check) => check.status)).toEqual(["success"]);
      expect(finished.checksState).toBe("passing");
      const waiting = evaluatePullRequestWatch(
        {
          startedAt: "2026-10-10T09:53:31Z",
          headSha: "head",
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: "2026-10-10T09:53:31Z",
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        },
        {
          capabilities: watchCapabilities,
          headSha: "head",
          checks: decode([newer, older]).checks,
          mergeability: "mergeable",
          author: null,
        },
        [],
        0,
      );
      expect(waiting.changes).toEqual([]);
      const ready = {
        capabilities: watchCapabilities,
        headSha: "head",
        checks: finished.checks,
        mergeability: "mergeable" as const,
        author: null,
      };
      const notified = evaluatePullRequestWatch(waiting.next, ready, [], 0);
      expect(notified.changes).toEqual([{ kind: "checks-passed", count: 1, required: false }]);
      expect(evaluatePullRequestWatch(notified.next, ready, [], 0).changes).toEqual([]);
    },
  );

  it("keeps a check pending while another run of it on the same commit is still going", () => {
    const finished = {
      name: "check",
      workflowName: "Checks",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      startedAt: "2026-10-08T04:06:10Z",
      completedAt: "2026-10-08T04:18:58Z",
    };
    const running = {
      ...finished,
      status: "IN_PROGRESS",
      conclusion: null,
      startedAt: "2026-10-08T04:06:13Z",
      completedAt: "0001-01-01T00:00:00Z",
    };
    const queued = { ...running, status: "QUEUED", startedAt: "0001-01-01T00:00:00Z" };
    const checksOf = (rollup: ReadonlyArray<Record<string, unknown>>) => {
      const detail = detailOf(rollup.map(inWorkflow));
      return [detail.checks.map((check) => [check.name, check.status]), detail.checksState];
    };

    for (const rollup of [
      [finished, running],
      [running, finished],
      [finished, queued],
      [queued, finished],
    ]) {
      expect(checksOf(rollup)).toEqual([[["check", "pending"]], "pending"]);
    }
    const held = {
      ...running,
      status: "WAITING",
      pendingDeploymentRequest: { reviewers: { totalCount: 1 } },
    };
    for (const rollup of [
      [finished, held],
      [held, finished],
    ]) {
      expect(checksOf(rollup)).toEqual([[["check", "action-required"]], "pending"]);
    }
    const timer = { ...held, pendingDeploymentRequest: { reviewers: { totalCount: 0 } } };
    for (const rollup of [
      [timer, held],
      [held, timer],
      [running, held],
      [held, running],
    ]) {
      expect(checksOf(rollup)).toEqual([[["check", "pending"]], "pending"]);
    }
  });

  it("drops a cancelled check whose workflow run was superseded by a newer run on the head", () => {
    const superseded = {
      workflowName: "CI",
      workflowId: "W_kwDORLtfbc4N00ni",
      runNumber: 95379,
      status: "COMPLETED",
      startedAt: "2026-10-30T10:00:00Z",
      completedAt: "2026-10-30T10:00:05Z",
    };
    const replacement = {
      workflowName: "CI",
      workflowId: "W_kwDORLtfbc4N00ni",
      runNumber: 95380,
      status: "COMPLETED",
      conclusion: "SUCCESS",
      startedAt: "2026-10-30T10:00:10Z",
      completedAt: "2026-10-30T10:05:00Z",
    };
    const rollup = [
      inWorkflow({ ...superseded, name: "check", conclusion: "CANCELLED" }),
      inWorkflow({
        ...superseded,
        name: "web browser tests (runner ${{ matrix.slice }} of 6)",
        conclusion: "CANCELLED",
      }),
      inWorkflow({ ...replacement, name: "check" }),
      inWorkflow({ ...replacement, name: "web browser tests (runner 1 of 6)" }),
      inWorkflow({ ...replacement, name: "web browser tests (runner 2 of 6)" }),
    ];
    const detail = detailOf(rollup);

    expect([detail.checks.map((check) => [check.name, check.status]), detail.checksState]).toEqual([
      [
        ["check", "success"],
        ["web browser tests (runner 1 of 6)", "success"],
        ["web browser tests (runner 2 of 6)", "success"],
      ],
      "passing",
    ]);
  });

  it.each([["a pull request run", "pull_request", "pull_request", "FAILURE", false, "failure"]])(
    "keeps an older run's check when the newer run is %s",
    (_label, olderEvent, newerEvent, conclusion, isRequired, status) => {
      const detail = detailOf([
        inWorkflow({
          name: "test (packages/shared)",
          workflowName: "CI",
          event: olderEvent,
          runNumber: 41,
          conclusion,
          isRequired,
        }),
        inWorkflow({
          name: "test (apps/server)",
          workflowName: "CI",
          event: newerEvent,
          runNumber: 42,
          conclusion: "SUCCESS",
        }),
      ]);

      expect(detail.checks.map((check) => [check.name, check.status])).toContainEqual([
        "test (packages/shared)",
        status,
      ]);
      expect(detail.checksState).toBe("failing");
    },
  );

  it("merges reviews with comments in time order and keeps a bodyless approval", () => {
    const detail = expectSuccess(activity(JSON.parse(detailJson) as Record<string, unknown>));
    expect(detail.comments.map((comment) => comment.id)).toEqual(["r1", "c1", "r2"]);
    expect(detail.comments.at(-1)?.reviewState).toBe("APPROVED");
  });

  it("drops the bodyless review GitHub opens to hold line comments", () => {
    const raw = JSON.parse(detailJson) as Record<string, unknown>;
    const detail = expectSuccess(
      activity({
        ...raw,
        reviews: [
          { id: "r4", body: "", state: "COMMENTED", submittedAt: "2026-07-07T00:00:00Z" },
          {
            id: "r5",
            body: "Looks good.",
            state: "COMMENTED",
            submittedAt: "2026-07-08T00:00:00Z",
          },
        ],
      }),
    );

    expect(detail.comments.map((comment) => comment.id)).toEqual(["c1", "r5"]);
  });
});

describe("review thread decoding", () => {
  const threadsJson = (
    nodes: ReadonlyArray<Record<string, unknown>>,
    totalCount = nodes.length,
    pageInfo: Record<string, unknown> = { hasNextPage: false, endCursor: null },
  ): string =>
    JSON.stringify({
      data: { repository: { pullRequest: { reviewThreads: { totalCount, pageInfo, nodes } } } },
    });

  it("carries every reply, not only the remark each thread opened with", () => {
    const result = expectSuccess(
      decodeReviewThreadsJson(
        threadsJson([
          {
            id: "PRRT_c",
            isResolved: false,
            path: "apps/server/src/ws.ts",
            comments: {
              nodes: [
                { id: "t1", body: "fix this", createdAt: "2026-07-01T00:00:00Z" },
                {
                  id: "t2",
                  body: "fixed",
                  createdAt: "2026-07-01T01:00:00Z",
                  pullRequestReview: {
                    url: "https://github.com/acme/web/pull/1#pullrequestreview-9",
                  },
                },
              ],
            },
          },
        ]),
      ),
    );
    const comments = reviewThreadConversation(result.threads.map((entry) => entry.thread));
    expect(comments.map((comment) => comment.id)).toEqual(["t1", "t2"]);
    // A reply-only review has no text of its own; its link finds it through the reply it posted.
    expect(result.threads[0]?.thread.comments.map((comment) => comment.reviewUrl)).toEqual([
      undefined,
      "https://github.com/acme/web/pull/1#pullrequestreview-9",
    ]);
  });

  it("ends a thread's walk on the last page, which still names a cursor, counting what it hid", () => {
    const decoded = expectSuccess(
      decodeReviewThreadCommentsJson(
        JSON.stringify({
          data: {
            repository: { pullRequest: { id: "PR_1" } },
            node: {
              pullRequest: { id: "PR_1" },
              comments: {
                pageInfo: { hasNextPage: false, endCursor: "Y3Vyc29yOjk" },
                nodes: [
                  { id: "t8", body: "spam", createdAt: "2026-07-01T00:00:00Z", isMinimized: true },
                  { id: "t9", body: "last", createdAt: "2026-07-01T00:00:00Z" },
                ],
              },
            },
          },
        }),
      ),
    );
    expect(decoded.comments.map((comment) => comment.id)).toEqual(["t9"]);
    expect(decoded.hiddenCount).toBe(1);
    expect(decoded.nextCursor).toBeNull();
  });
});

describe("repository access decoding", () => {
  const repositoryJson = (viewerPermission?: string | null) =>
    JSON.stringify({
      data: {
        repository: {
          pullRequest: null,
          mergeCommitAllowed: true,
          squashMergeAllowed: false,
          rebaseMergeAllowed: true,
          autoMergeAllowed: true,
          viewerPermission: viewerPermission ?? null,
        },
      },
    });

  it("counts the roles that can push as write, and the ones that cannot as read", () => {
    for (const permission of ["ADMIN", "MAINTAIN", "WRITE"]) {
      expect(expectSuccess(decodeViewerPermissionsJson(repositoryJson(permission))).canWrite).toBe(
        true,
      );
    }
    for (const permission of ["TRIAGE", "READ", "NONE"]) {
      expect(expectSuccess(decodeViewerPermissionsJson(repositoryJson(permission))).canWrite).toBe(
        false,
      );
    }
  });

  it("grants write and triage to a GitHub App, which GitHub answers with a null permission", () => {
    const access = expectSuccess(decodeViewerPermissionsJson(repositoryJson(null)));
    expect(access.canWrite).toBe(true);
    expect(access.canTriage).toBe(true);
  });
});

describe("viewer permission decoding", () => {
  const viewerJson = (repository: Record<string, unknown>) =>
    JSON.stringify({
      data: {
        repository: {
          mergeCommitAllowed: true,
          squashMergeAllowed: false,
          rebaseMergeAllowed: true,
          autoMergeAllowed: true,
          ...repository,
        },
      },
    });

  it("says no to a passer-by on a repository they can only read", () => {
    expect(
      expectSuccess(
        decodeViewerPermissionsJson(
          viewerJson({
            viewerPermission: "READ",
            pullRequest: {
              headRefOid: "abc123",
              viewerCanUpdate: false,
              viewerDidAuthor: false,
              headRepository: null,
            },
          }),
        ),
      ),
    ).toEqual({
      headSha: "abc123",
      autoMergeAllowed: true,
      canWrite: false,
      canTriage: false,
      canUpdate: false,
      didAuthor: false,
      canDeleteBranch: false,
    });
  });
});

describe("review thread decoding", () => {
  const threadsJson = (
    nodes: ReadonlyArray<Record<string, unknown>>,
    pullRequest: Record<string, unknown> = {},
  ) =>
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: { totalCount: nodes.length, nodes },
            author: null,
            comments: { nodes: [] },
            reviewRequests: { nodes: [] },
            latestReviews: { nodes: [] },
            ...pullRequest,
          },
        },
      },
    });

  const comment = (id: string, body: string) => ({
    id,
    author: { login: "bilal", avatarUrl: "https://avatars/b.png" },
    body,
    createdAt: "2026-07-01T00:00:00Z",
    url: `https://github.com/acme/web/pull/1#discussion_r${id}`,
  });

  it("anchors a thread to its line and side, keeping the whole conversation", () => {
    const reviewThreads = expectSuccess(
      decodeReviewThreadsJson(
        threadsJson([
          {
            id: "PRRT_1",
            isResolved: false,
            isOutdated: false,
            path: "src/a.ts",
            line: 42,
            diffSide: "LEFT",
            comments: {
              totalCount: 2,
              nodes: [
                { ...comment("c1", "first"), lastEditedAt: "2026-07-02T00:00:00Z" },
                comment("c2", "second"),
              ],
            },
          },
        ]),
      ),
    );
    expect(reviewThreads.threads.map((entry) => entry.thread)).toEqual([
      {
        id: "PRRT_1",
        path: "src/a.ts",
        line: 42,
        side: "left",
        isResolved: false,
        isOutdated: false,
        comments: [
          {
            id: "c1",
            author: { login: "bilal", name: null, avatarUrl: "https://avatars/b.png" },
            body: "first",
            createdAt: "2026-07-01T00:00:00Z",
            editedAt: "2026-07-02T00:00:00Z",
            url: "https://github.com/acme/web/pull/1#discussion_rc1",
            reactions: [],
          },
          {
            id: "c2",
            author: { login: "bilal", name: null, avatarUrl: "https://avatars/b.png" },
            body: "second",
            createdAt: "2026-07-01T00:00:00Z",
            editedAt: null,
            url: "https://github.com/acme/web/pull/1#discussion_rc2",
            reactions: [],
          },
        ],
      },
    ]);
    expect(
      reviewThreadConversation(reviewThreads.threads.map((entry) => entry.thread))[0]?.editedAt,
    ).toBe("2026-07-02T00:00:00Z");
  });
});

describe("ReviewThreads", () => {
  it("bounds the nested comment cost of the initial review query", () => {
    for (const query of [PullRequestConversation, ConversationThreadComments]) {
      expect(query.document).not.toMatch(/reactors|reactionGroups|commits\(|reviewRequests/u);
    }
    const match = ReviewThreads.document.match(
      /reviewThreads\(first:(\d+)[\s\S]*?\.\.\.ThreadComment[\s\S]*$/u,
    );
    const comments = ReviewThreads.document.match(/comments\(first:(\d+)\)\{totalCount/u);

    expect(match).not.toBeNull();
    expect(comments).not.toBeNull();
    if (match === null || comments === null) throw new Error("expected review-thread connections");
    expect(Number(match[1]) * Number(comments[1])).toBeLessThanOrEqual(1_000);
    // A page of names for each remark made this query 14 points. Only the description has one.
    expect(ReviewThreads.document.match(/\.\.\.Reactors/gu)).toHaveLength(1);
    expect(ReviewThreadPages.document).not.toContain("...Reactors");
  });
});

describe("reviewer candidate decoding", () => {
  const candidatesJson = (input: {
    readonly assignable: ReadonlyArray<Record<string, unknown> | null>;
    readonly requested?: ReadonlyArray<Record<string, unknown> | null>;
    readonly author?: string;
    readonly hasNextPage?: boolean;
  }) =>
    JSON.stringify({
      data: {
        repository: {
          assignableUsers: {
            pageInfo: { hasNextPage: input.hasNextPage ?? false },
            nodes: input.assignable.map((node) =>
              node === null ? null : { name: null, avatarUrl: "", ...node },
            ),
          },
          pullRequest: {
            author: input.author === undefined ? null : { __typename: "User", login: input.author },
            reviewRequests: {
              nodes: (input.requested ?? []).map((requestedReviewer) => ({
                requestedReviewer:
                  requestedReviewer === null
                    ? null
                    : "slug" in requestedReviewer
                      ? {
                          __typename: "Team",
                          teamAvatarUrl: null,
                          ...requestedReviewer,
                        }
                      : { __typename: "User", name: null, avatarUrl: "", ...requestedReviewer },
              })),
            },
          },
        },
      },
    });

  it("leaves the author out of the people their own pull request can be sent to", () => {
    const list = expectSuccess(
      decodeReviewerCandidatesJson(
        candidatesJson({
          assignable: [{ login: "bilal" }, { login: "octocat", name: "The Octocat" }],
          author: "bilal",
        }),
      ),
    );
    expect(list.candidates).toEqual([
      {
        id: "octocat",
        kind: "user",
        login: "octocat",
        name: "The Octocat",
        avatarUrl: null,
        isRequested: false,
      },
    ]);
    expect(list.truncated).toBe(false);
  });
});

describe("review submission payload", () => {
  it("sends the verdict, the summary and every line comment in one body", () => {
    const payload = buildReviewSubmission({
      verdict: "request-changes",
      body: "Two things.",
      expectedHeadSha: "0a1b2c3d4e5f",
      comments: [
        {
          path: "src/a.ts",
          position: { kind: "added", newLine: 12 },
          body: "rename this",
        },
        {
          path: "src/b.ts",
          position: { kind: "deleted", oldLine: 3 },
          body: "why remove?",
        },
      ],
    });
    expect(payload).toEqual({
      commit_id: "0a1b2c3d4e5f",
      event: "REQUEST_CHANGES",
      body: "Two things.",
      comments: [
        { path: "src/a.ts", line: 12, side: "RIGHT", body: "rename this" },
        { path: "src/b.ts", line: 3, side: "LEFT", body: "why remove?" },
      ],
    });
  });

  it("combines comments only at the same GitHub position after normalizing one-line ranges", () => {
    const payload = buildReviewSubmission({
      verdict: "comment",
      body: "",
      comments: [
        {
          path: "src/a.ts",
          startPosition: { kind: "context", oldLine: 4, newLine: 5, side: "right" },
          position: { kind: "added", newLine: 9 },
          body: "this block",
        },
        {
          path: "src/b.ts",
          startPosition: { kind: "added", newLine: 2 },
          position: { kind: "added", newLine: 2 },
          body: "this line",
        },
        {
          path: "src/a.ts",
          position: { kind: "added", newLine: 9 },
          body: "just the end",
        },
        {
          path: "src/b.ts",
          position: { kind: "added", newLine: 2 },
          body: "another note",
        },
        {
          path: "src/b.ts",
          position: { kind: "deleted", oldLine: 2 },
          body: "old line",
        },
      ],
    });
    expect(payload.comments).toEqual([
      {
        path: "src/a.ts",
        start_line: 5,
        start_side: "RIGHT",
        line: 9,
        side: "RIGHT",
        body: "this block",
      },
      { path: "src/b.ts", line: 2, side: "RIGHT", body: "this line\n\nanother note" },
      { path: "src/a.ts", line: 9, side: "RIGHT", body: "just the end" },
      { path: "src/b.ts", line: 2, side: "LEFT", body: "old line" },
    ]);
  });
});

describe("decodePullRequestFilesJson", () => {
  it("points an added file at /dev/null on the left and a removed one on the right", () => {
    const result = expectSuccess(
      decodePullRequestFilesJson(
        JSON.stringify([
          { filename: "src/new.ts", status: "added", patch: "@@ -0,0 +1 @@\n+hello" },
          { filename: "src/gone.ts", status: "removed", patch: "@@ -1 +0,0 @@\n-bye" },
        ]),
      ),
    );

    expect(result.patch).toBe(
      [
        "diff --git a/src/new.ts b/src/new.ts",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/src/new.ts",
        "@@ -0,0 +1 @@",
        "+hello",
        "diff --git a/src/gone.ts b/src/gone.ts",
        "deleted file mode 100644",
        "--- a/src/gone.ts",
        "+++ /dev/null",
        "@@ -1 +0,0 @@",
        "-bye",
        "",
      ].join("\n"),
    );
  });

  it("names both paths of a rename, counting its hunks against the old one", () => {
    const result = expectSuccess(
      decodePullRequestFilesJson(
        JSON.stringify([
          {
            filename: "src/new.ts",
            status: "renamed",
            previous_filename: "src/old.ts",
            patch: "@@ -1 +1 @@\n-old\n+new",
          },
        ]),
      ),
    );

    expect(result.patch).toBe(
      [
        "diff --git a/src/old.ts b/src/new.ts",
        "similarity index 0%",
        "rename from src/old.ts",
        "rename to src/new.ts",
        "--- a/src/old.ts",
        "+++ b/src/new.ts",
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "",
      ].join("\n"),
    );
  });

  it("still lists a file GitHub sent no hunks for, and says what was withheld", () => {
    const result = expectSuccess(
      decodePullRequestFilesJson(
        JSON.stringify([
          { filename: "logo.png", status: "modified", additions: 4, deletions: 2 },
          {
            filename: "src/app.ts",
            status: "modified",
            additions: 1,
            deletions: 1,
            patch: "@@ -1 +1 @@\n-old\n+new",
          },
        ]),
      ),
    );

    expect(result.patch).toContain("diff --git a/logo.png b/logo.png");
    expect(result.patch).toContain("diff --git a/src/app.ts b/src/app.ts");
    expect(result.truncated).toBe(true);
    expect(result.rawCount).toBe(2);
  });
});

describe("host-native stack decoding", () => {
  function stack(overrides: Record<string, unknown> = {}) {
    return {
      id: 42,
      number: 3,
      node_id: "STK_kwDO",
      url: "https://api.github.com/repos/acme/web/stacks/3",
      base: { ref: "main", sha: "abc" },
      open: true,
      created_at: "2026-09-01T00:00:00Z",
      pull_requests: [
        {
          number: 10,
          head: { ref: "feat/one" },
          state: "closed",
          merged_at: "2026-09-02T00:00:00Z",
        },
        { number: 11, head: { ref: "feat/two" }, state: "open", merged_at: null },
        { number: 12, head: { ref: "feat/three" }, state: "closed", merged_at: null },
      ],
      ...overrides,
    };
  }

  function expectStack(overrides: Record<string, unknown> = {}) {
    const decoded = expectSuccess(decodePullRequestStacksJson(JSON.stringify([stack(overrides)])));
    if (decoded === null) throw new Error("expected a stack");
    return decoded;
  }

  it("reads the first stack, bottom to top, with merged_at outranking state", () => {
    expect(expectStack()).toEqual({
      id: "42",
      number: 3,
      url: "https://api.github.com/repos/acme/web/stacks/3",
      base: "main",
      layers: [
        { number: 10, headBranch: "feat/one", state: "merged" },
        { number: 11, headBranch: "feat/two", state: "open" },
        { number: 12, headBranch: "feat/three", state: "closed" },
      ],
    });
  });
});

const decodeWatchedResult = Schema.decodeUnknownSync(PullRequestWatchFingerprint.result);
const decodeWatched = (pullRequest: object) =>
  decodeWatchedResult({ repository: { pullRequest } }).repository!.pullRequest!;

describe("repository references", () => {
  it.each([['say "hi"', 'repo:o/r in:title "say \\"hi\\"" sort:updated-desc']])(
    "searches %j as %j",
    (query, q) => {
      expect(referenceSearchQuery("o/r", query)).toBe(q);
    },
  );

  it("puts the exact number first and maps issue and pull request states", () => {
    const result = toRepositoryReferences({
      search: {
        pageInfo: { hasNextPage: true },
        nodes: [
          { __typename: "PullRequest", number: 3, title: "Merged", pullRequestState: "MERGED" },
          { __typename: "Issue", number: 2, title: "Closed", issueState: "CLOSED" },
          null,
        ],
      },
      repository: {
        issueOrPullRequest: { __typename: "Issue", number: 1, title: "Exact", issueState: "OPEN" },
      },
    });
    expect(result).toEqual({
      items: [
        { reference: "#1", kind: "issue", number: 1, title: "Exact", state: "open" },
        { reference: "#3", kind: "change-request", number: 3, title: "Merged", state: "merged" },
        { reference: "#2", kind: "issue", number: 2, title: "Closed", state: "closed" },
      ],
      truncated: true,
    });
  });
});

describe("pull request watch fingerprints", () => {
  it("moves status with checks and queue removals, and remarks with comments, not across", () => {
    const pullRequest = (input: {
      readonly running: number;
      readonly failed: number;
      readonly commentEditedAt: string | null;
      readonly reviews: number;
      readonly removals: number;
      readonly timelineItems: number;
      readonly reaction?: string;
    }) => ({
      state: "OPEN",
      mergeable: "MERGEABLE",
      headRefOid: "abc123",
      comments: { totalCount: 1, nodes: [{ lastEditedAt: input.commentEditedAt }] },
      reviews: { totalCount: input.reviews, nodes: [] },
      reviewThreads: { totalCount: 0 },
      reactionGroups: [
        { content: "THUMBS_UP", reactors: { totalCount: 0 } },
        ...(input.reaction === undefined
          ? []
          : [{ content: input.reaction, reactors: { totalCount: 1 } }]),
      ],
      mergeQueueRemovals: { totalCount: input.timelineItems, filteredCount: input.removals },
      commits: {
        nodes: [
          {
            commit: {
              statusCheckRollup: {
                contexts: {
                  checkRunCountsByState: [
                    { state: "IN_PROGRESS", count: input.running },
                    { state: "FAILURE", count: input.failed },
                    { state: "SUCCESS", count: 0 },
                  ],
                  statusContextCountsByState: null,
                },
              },
            },
          },
        ],
      },
    });
    const fingerprint = (input: Parameters<typeof pullRequest>[0]) =>
      toPullRequestWatchFingerprint(decodeWatched(pullRequest(input)));
    const base = {
      running: 2,
      failed: 0,
      commentEditedAt: null,
      reviews: 1,
      removals: 0,
      timelineItems: 3,
    };
    const before = fingerprint(base);
    const checkFinished = fingerprint({ ...base, running: 1, failed: 1 });
    const summaryEdited = fingerprint({ ...base, commentEditedAt: "2026-10-05T23:47:43Z" });
    const replied = fingerprint({ ...base, reviews: 2 });

    expect(checkFinished.status).not.toBe(before.status);
    expect(checkFinished.remarks).toBe(before.remarks);
    expect(summaryEdited.remarks).not.toBe(before.remarks);
    expect(summaryEdited.status).toBe(before.status);
    expect(replied.remarks).not.toBe(before.remarks);
    // A review bot swapping 👀 for 👍 keeps the reaction count.
    const reviewing = fingerprint({ ...base, reaction: "EYES" });
    expect(reviewing.remarks).not.toBe(before.remarks);
    expect(fingerprint({ ...base, reaction: "THUMBS_UP" }).remarks).not.toBe(reviewing.remarks);
    // Queued and dropped between two passes leaves the head and its checks as they were.
    const dropped = fingerprint({ ...base, removals: 1, timelineItems: 5 });
    expect(dropped.status).not.toBe(before.status);
    expect(dropped.remarks).toBe(before.remarks);
    // GitHub's totalCount counts every timeline item, whatever itemTypes asks for.
    const queued = fingerprint({ ...base, timelineItems: 4 });
    expect(queued.status).toBe(before.status);
  });
});

describe("head workflow runs", () => {
  const url = "https://github.com/acme/web/actions/runs/51531903326";
  const run = { __typename: "WorkflowRun", id: "WFR_1", url, workflow: { name: "CI" } };
  const suite = { status: "COMPLETED", conclusion: "SUCCESS", workflowRun: run };
  const read = (suites: ReadonlyArray<Record<string, unknown>>, totalCount = suites.length) =>
    toHeadWorkflowRuns({
      repository: {
        pullRequest: {
          commits: { nodes: [{ commit: { checkSuites: { totalCount, nodes: suites } } }] },
        },
      },
    } as unknown as Parameters<typeof toHeadWorkflowRuns>[0]);

  // Undefined sends the caller to the runs API, which alone can tell these apart.
  it.each([
    { name: "a run the credential may not see", runs: read([{ ...suite, workflowRun: null }]) },
    { name: "more suites than one page", runs: read([suite], 101) },
  ])("does not vouch for $name", ({ runs }) => {
    expect(runs).toBeUndefined();
  });

  it("reports a queued run that has no jobs yet and one held for approval", () => {
    const queued = { ...suite, status: "QUEUED", conclusion: null };
    expect(read([suite, queued])).toEqual({
      awaitingApproval: false,
      unfinished: [{ pullRequestNumbers: [], id: 51531903326, name: "CI", url, status: "pending" }],
    });
    expect(read([{ ...suite, conclusion: "ACTION_REQUIRED" }])).toEqual({
      awaitingApproval: true,
      unfinished: [],
    });
  });
});
