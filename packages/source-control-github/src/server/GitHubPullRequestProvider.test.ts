import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";

import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import type {
  GitHubPullRequestCore,
  GitHubPullRequestSearchItem,
} from "./gitHubPullRequestJson.ts";
import { gitHubViewerPermissions, make } from "./GitHubPullRequestProvider.ts";

const mockGitHubPullRequestApi = Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi);
/** The API with a policy that runs every call as it is: these tests map answers, not accounts. */
const mockApi = (api: Parameters<typeof mockGitHubPullRequestApi>[0]) =>
  Layer.merge(
    mockGitHubPullRequestApi({ getPullRequestChecks: () => Effect.succeed(null), ...api }),
    Layer.mock(GitHubRequestPolicy.GitHubRequestPolicy)({
      withRepositoryAccount: (_input, effect) => effect,
    }),
  );

const coreFields = {
  maintainerCanModify: true,
  canEditMaintainerEdits: false,
  reviewRequestTeams: [],
  checksTruncated: false,
  comparison: { behindBy: 0, viewerCanUpdate: true },
  viewerAccess: {
    canWrite: true,
    canTriage: true,
    canUpdate: true,
    didAuthor: false,
    mergeCapabilities: { merge: true, squash: true, rebase: true },
    autoMergeAllowed: true,
  },
};

it.effect("names the Enterprise Server variables when its host has no credential", () =>
  Effect.gen(function* () {
    const host = "github.example.com";
    const provider = yield* make.pipe(
      Effect.provide(
        mockApi({
          getViewerLogin: () => Effect.fail(new GitHubCredentials.GitHubCliMissingError({ host })),
        }),
      ),
    );
    const error = yield* provider.getViewer({ cwd: "/w", host }).pipe(Effect.flip);
    expect(error.reason).toBe("missing-tool");
    // PullRequestService shows the requirement in place of the error's own detail.
    const shown = provider.unavailableRequirement?.missing ?? error.detail;
    expect(shown).toContain("GH_ENTERPRISE_TOKEN and GH_HOST");
    expect(shown).toContain("gh auth login --hostname github.example.com");
  }),
);

it.effect("maps credential verification failures without relabeling operation failures", () =>
  Effect.gen(function* () {
    let verificationFails = true;
    let operations = 0;
    const provider = yield* make.pipe(
      Effect.provide(
        mockApi({
          revalidateChecks: (_input, read) => read,
          withVerifiedCredential: (_input, use) =>
            verificationFails
              ? Effect.fail(
                  new GitHubPullRequestApi.GitHubViewerLoginUnavailableError({
                    cwd: "/w",
                  }),
                )
              : use({ accountId: "123", viewer: "viewer", credentialFingerprint: "fingerprint" }),
        }),
      ),
    );
    const verify = provider.withVerifiedCredential;
    if (verify === undefined)
      return yield* Effect.die("credential verification was not implemented");
    const input = { cwd: "/w", host: "github.com" };
    const operation = () =>
      Effect.sync(() => {
        operations++;
      }).pipe(Effect.andThen(Effect.fail("operation-failed")));
    expect(yield* verify(input, operation).pipe(Effect.flip)).toMatchObject({
      _tag: "PullRequestProviderError",
      operation: "routeIdentity",
    });
    expect(operations).toBe(0);
    verificationFails = false;
    expect(yield* verify(input, operation).pipe(Effect.flip)).toBe("operation-failed");
    expect(operations).toBe(1);
  }),
);

it.effect.each([
  { status: 403, githubErrorTypes: [], reason: "forbidden" },
  { status: 503, githubErrorTypes: [], reason: "failed" },
  { status: 200, githubErrorTypes: ["FORBIDDEN"], reason: "forbidden" },
])("classifies GitHub response $status as $reason", ({ status, githubErrorTypes, reason }) =>
  Effect.gen(function* () {
    const provider = yield* make.pipe(
      Effect.provide(
        mockApi({
          revalidateChecks: (_input, read) => read,
          getPullRequestDetail: () =>
            Effect.fail(
              new GitHubRequestPolicy.GitHubApiResponseError({
                host: "github.com",
                operation: "detail",
                status,
                githubErrorTypes,
              }),
            ),
        }),
      ),
    );
    const error = yield* provider
      .getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      })
      .pipe(Effect.flip);
    expect(error.reason).toBe(reason);
  }),
);

describe("gitHubViewerPermissions", () => {
  it("offers everything to a viewer who can write to the repository", () => {
    expect(
      gitHubViewerPermissions({
        canWrite: true,
        canDeleteBranch: true,
        canTriage: true,
        canUpdate: true,
        didAuthor: false,
        autoMergeAllowed: true,
      }),
    ).toEqual({
      actions: [
        "delete-branch",
        "merge",
        "enable-auto-merge",
        "disable-auto-merge",
        "revert",
        "approve-workflows",
        "ready",
        "draft",
        "close",
        "reopen",
      ],
      comment: true,
      resolve: true,
      stackRebase: true,
      verdicts: ["comment", "approve", "request-changes"],
      requestReviewers: true,
      labels: true,
    });
  });

  it("leaves a passer-by on a repository they can only read nothing but the review", () => {
    expect(
      gitHubViewerPermissions({
        canWrite: false,
        canTriage: false,
        canUpdate: false,
        didAuthor: false,
        autoMergeAllowed: true,
      }),
    ).toEqual({
      actions: [],
      comment: true,
      resolve: false,
      verdicts: ["comment", "approve", "request-changes"],
      requestReviewers: false,
      labels: false,
    });
  });

  it("keeps an author's own pull request theirs to close, with read access and no more", () => {
    expect(
      gitHubViewerPermissions({
        canWrite: false,
        canTriage: false,
        canUpdate: true,
        didAuthor: true,
        autoMergeAllowed: true,
      }),
    ).toEqual({
      actions: ["ready", "draft", "close", "reopen"],
      comment: true,
      resolve: true,
      verdicts: ["comment"],
      requestReviewers: false,
      labels: false,
    });
  });

  it.effect("uses the permissions carried by the core read without a second request", () =>
    Effect.gen(function* () {
      const provider = yield* make;
      const detail = yield* provider.getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      expect(detail.viewerPermissions).toEqual({
        maintainerEdits: false,
        actions: ["ready", "draft", "close", "reopen"],
        comment: true,
        resolve: false,
        verdicts: ["comment", "approve", "request-changes"],
        requestReviewers: false,
        labels: false,
      });
      expect(detail.workflowApprovalsRequired).toBeUndefined();
      expect(detail.checks).toContainEqual({
        name: "Workflow approval status",
        status: "action-required",
        description: "GitHub could not determine whether workflows are awaiting approval.",
        url: null,
        placeholder: true,
      });
      for (const fingerprint of ["broad", "restricted", "broad"]) {
        const scoped = yield* provider
          .getChangeRequest({
            cwd: "/w",
            repository: "acme/web",
            host: "github.com",
            number: 7,
          })
          .pipe(
            Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
              host: "github.com",
              token: Redacted.make("credential"),
              credentialFingerprint: fingerprint,
            }),
          );
        expect(scoped.mergeCapabilities.squash).toBe(fingerprint !== "restricted");
      }
    }).pipe(
      Effect.provide(
        mockApi({
          revalidateChecks: (_input, read) => read,
          getPullRequestDetail: () =>
            Effect.succeed({
              ...coreFields,
              comparison: null,
              viewerAccess: { ...coreFields.viewerAccess, canWrite: false, canTriage: false },
              number: 7,
              title: "Pull request 7",
              url: "https://github.com/acme/web/pull/7",
              author: null,
              isCrossRepository: true,
              headRepositoryOwner: null,
              headBranch: "feat/page",
              baseBranch: "main",
              state: "open" as const,
              isDraft: false,
              mergeability: "mergeable" as const,
              reviewDecision: null,
              additions: 1,
              deletions: 1,
              createdAt: "2026-07-01T00:00:00Z",
              updatedAt: "2026-07-02T00:00:00Z",
              reviewRequestLogins: [],
              hasTeamReviewRequest: false,
              checksState: null,
              labels: [],
              body: "",
              changedFiles: 1,
              mergedAt: null,
              closedAt: null,
              checks: [],
              comments: [],
              commits: [],
            }).pipe(
              Effect.flatMap((detail) =>
                GitHubRequestPolicy.PinnedGitHubCredential.pipe(
                  Effect.map((credential) => ({
                    ...detail,
                    viewerAccess: {
                      ...detail.viewerAccess,
                      mergeCapabilities: {
                        ...detail.viewerAccess.mergeCapabilities,
                        squash: credential?.credentialFingerprint !== "restricted",
                      },
                    },
                  })),
                ),
              ),
            ),
        }),
      ),
    ),
  );

  it.effect("keeps fork workflows awaiting approval out of the passing state", () =>
    Effect.gen(function* () {
      const provider = yield* make;
      const detail = yield* provider.getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      const readChecks = provider.getChangeRequestChecks;
      if (readChecks === undefined) return yield* Effect.die("checks read missing");
      expect(
        yield* readChecks({ cwd: "/w", repository: "acme/web", host: "github.com", number: 7 }),
      ).toEqual({ state: detail.state, checks: detail.checks, workflowApprovalsRequired: 1 });
      expect(detail.workflowApprovalsRequired).toBe(1);
      expect(detail.checks).toEqual([
        {
          name: "manual gate",
          status: "action-required",
          description: null,
          url: "https://example.com/manual-gate",
        },
        {
          name: "build",
          status: "success",
          description: null,
          url: null,
        },
        {
          name: "contributor tests",
          status: "action-required",
          description: "A maintainer must approve this workflow before it can run.",
          url: "https://github.com/acme/web/actions/runs/123",
        },
      ]);
    }).pipe(
      Effect.provide(
        mockApi({
          revalidateChecks: (_input, read) => read,
          getPullRequestDetail: () =>
            Effect.succeed({
              ...coreFields,
              number: 7,
              title: "Pull request 7",
              url: "https://github.com/acme/web/pull/7",
              author: null,
              isCrossRepository: true,
              headRepositoryOwner: "octocat",
              headSha: "abc123",
              headBranch: "feat/page",
              baseBranch: "main",
              state: "open",
              isDraft: false,
              mergeability: "mergeable",
              reviewDecision: null,
              additions: 1,
              deletions: 1,
              createdAt: "2026-07-01T00:00:00Z",
              updatedAt: "2026-07-02T00:00:00Z",
              reviewRequestLogins: [],
              hasTeamReviewRequest: false,
              checksState: "passing",
              labels: [],
              body: "",
              changedFiles: 1,
              mergedAt: null,
              closedAt: null,
              checks: [
                {
                  name: "manual gate",
                  status: "action-required",
                  description: null,
                  url: "https://example.com/manual-gate",
                },
                { name: "build", status: "success", description: null, url: null },
              ],
              comments: [],
              commits: [],
            }),
          getPullRequestChecks: () =>
            Effect.succeed({
              state: "open",
              isCrossRepository: true,
              headRepositoryOwner: "octocat",
              headSha: "abc123",
              headBranch: "feat/page",
              checks: [
                {
                  name: "manual gate",
                  status: "action-required",
                  description: null,
                  url: "https://example.com/manual-gate",
                },
                { name: "build", status: "success", description: null, url: null },
              ],
              workflowRuns: { awaitingApproval: true, supplemental: [], finished: false },
            }),
          listSupplementalWorkflowRuns: () => Effect.succeed([]),
          listWorkflowRunsRequiringApproval: () =>
            Effect.succeed([
              {
                pullRequestNumbers: [7],
                id: 123,
                name: "contributor tests",
                url: "https://github.com/acme/web/actions/runs/123",
              },
            ]),
          getViewerAccess: () =>
            Effect.succeed({
              canWrite: true,
              canTriage: true,
              canUpdate: true,
              didAuthor: false,
              mergeCapabilities: { merge: true, squash: true, rebase: true },
              autoMergeAllowed: true,
            }),
        }),
      ),
    ),
  );
});

const openDetail = {
  ...coreFields,
  number: 7,
  title: "Pull request 7",
  url: "https://github.com/acme/web/pull/7",
  author: null,
  isCrossRepository: true,
  headRepositoryOwner: "acme",
  headSha: "abc123",
  headBranch: "feat/page",
  baseBranch: "main",
  state: "open" as const,
  isDraft: false,
  mergeability: "mergeable" as const,
  reviewDecision: null,
  additions: 1,
  deletions: 1,
  createdAt: "2026-07-01T00:00:00Z",
  updatedAt: "2026-07-02T00:00:00Z",
  reviewRequestLogins: [],
  hasTeamReviewRequest: false,
  checksState: null,
  labels: [],
  body: "",
  changedFiles: 1,
  mergedAt: null,
  closedAt: null,
  checks: [],
  comments: [],
  commits: [],
};

const sameRepositoryChecks = [
  { name: "CodeRabbit", status: "skipped" as const, description: null, url: null },
  {
    name: "lint",
    status: "pending" as const,
    description: null,
    url: "https://github.com/acme/web/actions/runs/201/job/1",
  },
];

it.effect("shows deployment reviewer holds without adding fork workflow approvals", () =>
  Effect.gen(function* () {
    const provider = yield* make;
    const input = { cwd: "/w", repository: "acme/web", host: "github.com", number: 7 };
    const detail = yield* provider.getChangeRequest(input);

    expect(detail.workflowApprovalsRequired).toBe(0);
    expect(detail.checks).toEqual([
      ...sameRepositoryChecks,
      {
        name: "CI",
        status: "pending",
        description: "This workflow run has not finished.",
        url: "https://github.com/acme/web/actions/runs/202",
      },
      {
        name: "deploy",
        status: "action-required",
        description: "This job is waiting for its environment's reviewers.",
        url: "https://github.com/acme/web/actions/runs/203/job/9",
      },
    ]);
    // Reading the checks alone keeps the same unfinished runs.
    const refreshed = yield* provider.getChangeRequestChecks!(input);
    expect(refreshed.checks).toEqual(detail.checks);
  }).pipe(
    Effect.provide(
      mockApi({
        revalidateChecks: (_input, read) => read,
        getPullRequestDetail: () =>
          Effect.succeed({ ...openDetail, isCrossRepository: false, checks: sameRepositoryChecks }),
        getPullRequestChecks: () =>
          Effect.succeed({
            ...openDetail,
            isCrossRepository: false,
            checks: sameRepositoryChecks,
            workflowRuns: { awaitingApproval: false, supplemental: [], finished: false },
          }),
        // Run 201 is represented by its running job; run 202 is queued before any job exists; run
        // 203 has a job held by its environment.
        listSupplementalWorkflowRuns: () =>
          Effect.succeed([
            {
              pullRequestNumbers: [],
              id: 201,
              name: "Lint",
              url: "https://github.com/acme/web/actions/runs/201",
              status: "pending",
            },
            {
              pullRequestNumbers: [],
              id: 202,
              name: "CI",
              url: "https://github.com/acme/web/actions/runs/202",
              status: "pending",
            },
            {
              pullRequestNumbers: [],
              id: 203,
              name: "deploy",
              url: "https://github.com/acme/web/actions/runs/203/job/9",
              status: "action-required",
            },
          ]),
        listWorkflowRunsRequiringApproval: () => Effect.succeed([]),
        getViewerAccess: () =>
          Effect.succeed({
            canWrite: true,
            canTriage: true,
            canUpdate: true,
            didAuthor: false,
            mergeCapabilities: { merge: true, squash: true, rebase: true },
            autoMergeAllowed: true,
          }),
      }),
    ),
  ),
);

describe("dispatched workflow outcomes", () => {
  const run = (id: number, status: "failure" | "success" | "pending", name = "CI") => ({
    pullRequestNumbers: [],
    id,
    name,
    url: `https://github.com/acme/web/actions/runs/${id}`,
    status,
  });
  const shown = (id: number, status: "failure" | "success") => ({
    name: "CI",
    status,
    ...(status === "failure" && { attemptId: String(id) }),
    description: null,
    url: run(id, status).url,
  });
  const queued = {
    name: "Deploy",
    status: "pending",
    description: "This workflow run has not finished.",
    url: run(40, "pending").url,
  };
  const review = { name: "CodeRabbit", status: "success" as const, description: null, url: null };
  const job = {
    name: "test",
    status: "success" as const,
    description: null,
    url: "https://github.com/acme/web/actions/runs/30/job/1",
  };
  // The suites know run 40 is queued. The listing adds what `listed` holds when it is asked for.
  const read = (
    checks: ReadonlyArray<typeof job | typeof review>,
    options: {
      readonly finished?: boolean;
      readonly fork?: boolean;
      readonly listed?: ReadonlyArray<ReturnType<typeof run>>;
    } = {},
  ) => {
    const asked: Array<string | null | undefined> = [];
    return Effect.gen(function* () {
      const provider = yield* make;
      const input = { cwd: "/w", repository: "acme/web", host: "github.com", number: 7 };
      return { checks: (yield* provider.getChangeRequestChecks!(input)).checks, asked };
    }).pipe(
      Effect.provide(
        mockApi({
          revalidateChecks: (_input, read) => read,
          getPullRequestChecks: () =>
            Effect.succeed({
              ...openDetail,
              isCrossRepository: options.fork === true,
              checks,
              workflowRuns: {
                awaitingApproval: false,
                supplemental: [run(40, "pending", "Deploy")],
                finished: options.finished !== false,
              },
            }),
          listSupplementalWorkflowRuns: ({ headBranch, runs }) => {
            asked.push(headBranch);
            const outcomes = options.listed ?? [run(10, "failure"), run(20, "success")];
            return Effect.succeed([...(runs ?? []), ...(headBranch == null ? [] : outcomes)]);
          },
        }),
      ),
    );
  };

  it.effect("stand in for the Actions jobs the rollup lacks, beside the runs still known", () =>
    Effect.gen(function* () {
      const { checks, asked } = yield* read([review]);
      expect(checks).toEqual([review, queued, shown(10, "failure"), shown(20, "success")]);
      expect(asked).toEqual(["feat/page"]);
    }),
  );

  it.effect("wait while the same workflow is still running", () =>
    Effect.gen(function* () {
      const listed = [run(10, "failure"), run(50, "pending")];
      expect((yield* read([review], { listed })).checks).toEqual([
        review,
        queued,
        { ...queued, name: "CI", url: run(50, "pending").url },
      ]);
    }),
  );

  // A job may belong to a later run that replaced the dispatched one; a fork's branch has no runs
  // in this repository. Neither is worth the request.
  it.effect("are not asked for beside an Actions job, on a fork, or when no run finished", () =>
    Effect.gen(function* () {
      const beside = yield* read([review, job]);
      expect(beside.checks).toEqual([review, job, queued]);
      expect(beside.asked).toEqual([null]);
      expect((yield* read([review], { fork: true })).asked).toEqual([null]);
      expect((yield* read([review], { finished: false })).asked).toEqual([null]);
    }),
  );
});

describe("getViewerPermissions", () => {
  const layerWithDetail = (
    detail: Effect.Effect<GitHubPullRequestCore, GitHubPullRequestApi.GitHubPullRequestApiError>,
    onDetail: (allowReserve: boolean) => void = () => {},
  ) =>
    mockApi({
      revalidateChecks: (_input, read) => read,
      getPullRequestDetail: () =>
        SourceControlRateLimit.Interactive.pipe(
          Effect.tap((allowReserve) => Effect.sync(() => onDetail(allowReserve))),
          Effect.flatMap(() => detail),
        ),
      getViewerAccess: () => Effect.die("Unexpected access read"),
    });

  it.effect("answers access and update-branch from the one detail read", () =>
    Effect.gen(function* () {
      const provider = yield* make;
      const permissions = yield* provider.getViewerPermissions({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      expect(permissions.actions).toContain("merge");
      expect(permissions.actions).toContain("update-branch");
      expect(permissions.updateMethods).toEqual(["merge", "rebase"]);
    }).pipe(
      Effect.provide(
        layerWithDetail(
          Effect.succeed({ ...openDetail, comparison: { behindBy: 3, viewerCanUpdate: true } }),
        ),
      ),
    ),
  );
});

describe("getChangeRequestActivity", () => {
  const readActivity = Effect.gen(function* () {
    const provider = yield* make;
    return yield* provider.getChangeRequestActivity({
      cwd: "/w",
      repository: "acme/web",
      host: "github.com",
      number: 7,
    });
  });

  const failingThreadRead = (error: GitHubPullRequestApi.GitHubPullRequestApiError) =>
    mockApi({
      getPullRequestActivity: () =>
        Effect.succeed({ author: null, comments: [], commits: [], truncated: false }),
      listReviewThreadComments: () => Effect.fail(error),
    });
  const retryAt = 1_900_000_000_000;

  it.effect.each([
    {
      name: "rate limit",
      error: new GitHubRequestPolicy.GitHubApiRateLimitError({
        host: "github.com",
        operation: "listReviewThreadComments",
        resource: "graphql",
        retryAt,
      }),
    },
    {
      name: "rate-limit pause",
      error: new SourceControlRateLimit.SourceControlRateLimitPausedError({
        provider: SourceControlProviderKind.make("github"),
        host: "github.com",
        resource: "graphql",
        retryAt,
      }),
    },
  ])("fails rate-limited when the review-thread read hits a $name", ({ error }) =>
    readActivity.pipe(
      Effect.flip,
      Effect.map((failure) =>
        expect(failure).toMatchObject({
          reason: "rate-limited",
          retryAt,
          rateLimitResource: "graphql",
        }),
      ),
      Effect.provide(failingThreadRead(error)),
    ),
  );

  it.effect(
    "keeps activity with truncated threads when the review-thread read fails otherwise",
    () =>
      readActivity.pipe(
        Effect.map((activity) => {
          expect(activity.reviewThreads).toEqual([]);
          expect(activity.reviewThreadsTruncated).toBe(true);
        }),
        Effect.provide(
          failingThreadRead(
            new GitHubRequestPolicy.GitHubApiResponseError({
              host: "github.com",
              operation: "listReviewThreadComments",
              status: 500,
            }),
          ),
        ),
      ),
  );
});

describe("listChangeRequests", () => {
  it.effect("counts a team review request as the viewer's only on search rows", () =>
    Effect.gen(function* () {
      const teamOnly = {
        number: 1,
        title: "Change",
        url: "https://github.com/acme/web/pull/1",
        author: null,
        headBranch: "feature",
        baseBranch: "main",
        state: "open" as const,
        isDraft: false,
        mergeability: "mergeable" as const,
        additions: 0,
        deletions: 0,
        createdAt: "2026-07-01T00:00:00Z",
        updatedAt: "2026-07-02T00:00:00Z",
        reviewRequestLogins: ["someone-else"],
        hasTeamReviewRequest: true,
        labels: [],
        reviewDecision: null,
        checksState: null,
      };
      const list = (continues: boolean, involvement: "all" | "reviewing") =>
        make.pipe(
          Effect.provide(
            mockApi({
              listPullRequests: () =>
                Effect.succeed({ items: [teamOnly], truncated: false, continues }),
            }),
          ),
          Effect.flatMap((provider) =>
            provider.listChangeRequests({
              cwd: "/w",
              host: "github.com",
              repository: "acme/web",
              state: "open",
              involvement,
              viewer: "Viewer",
              limit: 50,
            }),
          ),
        );
      const searched = yield* list(true, "reviewing");
      expect(searched.items[0]!.reviewRequestLogins).toEqual(["someone-else", "Viewer"]);
      const all = yield* list(true, "all");
      expect(all.items[0]!.reviewRequestLogins).toEqual(["someone-else"]);
      // The listing fallback keeps any team's request; it cannot say the team is the viewer's.
      const listed = yield* list(false, "reviewing");
      expect(listed.items[0]!.reviewRequestLogins).toEqual(["someone-else"]);
    }),
  );
});

describe("listChangeRequestsAcross", () => {
  const searched = (repository: string): GitHubPullRequestSearchItem => ({
    repository,
    number: 1,
    title: "Change",
    url: `https://github.com/${repository}/pull/1`,
    author: null,
    headBranch: "feature",
    baseBranch: "main",
    state: "open" as const,
    isDraft: false,
    mergeability: "mergeable" as const,
    additions: 0,
    deletions: 0,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-02T00:00:00Z",
    reviewRequestLogins: [],
    hasTeamReviewRequest: false,
    labels: [],
    reviewDecision: null,
    checksState: null,
  });
  const across = {
    cwd: "/w",
    host: "github.com",
    repositories: ["acme/web", "acme/docs"],
    state: "open" as const,
    involvement: "all" as const,
    viewer: "viewer",
    limit: 50,
  };
  it.effect(
    "rechecks only unresolved open rows on both list paths and isolates missing answers",
    () =>
      Effect.gen(function* () {
        const item = { ...searched("acme/web"), nodeId: "web", mergeability: "unknown" as const };
        const items = [
          item,
          { ...item, repository: "acme/docs", nodeId: "docs" },
          { ...item, number: 2, nodeId: "closed", state: "closed" as const },
          { ...searched("acme/web"), number: 3, nodeId: "known" },
          { ...item, number: 4, nodeId: "retargeted" },
        ];
        const reads: Array<ReadonlyArray<string>> = [];
        const provider = yield* make.pipe(
          Effect.provide(
            mockApi({
              listPullRequests: () =>
                Effect.succeed({ items: [item], truncated: true, continues: false }),
              searchPullRequests: () => Effect.succeed({ items, truncated: false }),
              listMergeability: ({ ids }) => {
                reads.push(ids);
                return Effect.succeed(
                  ids
                    .filter((id) => id !== "docs")
                    .reverse()
                    .map((id) => ({
                      __typename: "PullRequest" as const,
                      id,
                      state: "OPEN" as const,
                      mergeable: "CONFLICTING" as const,
                      headRefName: item.headBranch,
                      baseRefName: id === "retargeted" ? "release" : item.baseBranch,
                      updatedAt: item.updatedAt,
                    })),
                );
              },
            }),
          ),
        );
        const search = yield* provider.listChangeRequestsAcross!(across).pipe(Effect.forkChild);
        const list = yield* provider
          .listChangeRequests({ ...across, repository: item.repository })
          .pipe(Effect.forkChild);
        yield* TestClock.adjust("6 seconds");
        expect((yield* Fiber.join(search)).items.map((row) => row.mergeability)).toEqual([
          "conflicting",
          "unknown",
          "unknown",
          "mergeable",
          "unknown",
        ]);
        expect(yield* Fiber.join(list)).toMatchObject({
          items: [{ mergeability: "conflicting" }],
          truncated: true,
          continues: false,
        });
        expect(reads).toEqual(expect.arrayContaining([["web"], ["web", "docs", "retargeted"]]));
        expect(reads).toHaveLength(2);
      }),
  );

  it.effect("keeps the page and completed batches when a mergeability read stalls", () =>
    Effect.gen(function* () {
      const items = Array.from({ length: 101 }, (_, index) => ({
        ...searched("acme/web"),
        number: index + 1,
        nodeId: String(index),
        mergeability: "unknown" as const,
      }));
      const provider = yield* make.pipe(
        Effect.provide(
          mockApi({
            listPullRequests: () => Effect.succeed({ items, truncated: false, continues: true }),
            listMergeability: ({ ids }) =>
              ids.length > 1
                ? Effect.never
                : Effect.succeed([
                    {
                      __typename: "PullRequest" as const,
                      id: "100",
                      state: "OPEN" as const,
                      mergeable: "CONFLICTING" as const,
                      headRefName: "feature",
                      baseRefName: "main",
                      updatedAt: "2026-07-02T00:00:00Z",
                    },
                  ]),
          }),
        ),
      );
      const read = yield* provider
        .listChangeRequests({ ...across, repository: "acme/web", limit: 101 })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("3 seconds");
      const page = yield* Fiber.join(read);
      expect(page.items).toHaveLength(101);
      expect(page.items[0]?.mergeability).toBe("unknown");
      expect(page.items[100]?.mergeability).toBe("conflicting");
    }),
  );

  type Search = Parameters<
    GitHubPullRequestApi.GitHubPullRequestApi["Service"]["searchPullRequests"]
  >[0];
  // Pages answer in turn; a one-repository check for any pull request answers from `covered`.
  const providerAnswering = (input: {
    readonly pages: Array<GitHubPullRequestApi.GitHubPullRequestSearchBatch>;
    readonly covered?: (repository: string) => boolean;
    readonly checks?: Array<string>;
  }) =>
    make.pipe(
      Effect.provide(
        mockApi({
          searchPullRequests: (search: Search) => {
            if (search.state !== "all") return Effect.succeed(input.pages.shift()!);
            const repository = search.repositories[0]!;
            input.checks?.push(repository);
            return input.covered === undefined
              ? Effect.fail(
                  new GitHubPullRequestApi.GitHubViewerLoginUnavailableError({ cwd: search.cwd }),
                )
              : Effect.succeed({
                  items: input.covered(repository) ? [searched(repository)] : [],
                  truncated: false,
                });
          },
        }),
      ),
      Effect.map((provider) => provider.listChangeRequestsAcross!),
    );

  it.effect("believes silence about a repository search covers, and checks it once", () =>
    Effect.gen(function* () {
      const checks: Array<string> = [];
      const read = yield* providerAnswering({
        pages: [
          { items: [searched("acme/web")], truncated: false },
          { items: [searched("acme/web")], truncated: false },
        ],
        covered: () => true,
        checks,
      });
      expect((yield* read(across)).unresolved).toEqual([]);
      expect((yield* read(across)).unresolved).toEqual([]);
      expect(checks).toEqual(["acme/docs"]);
    }),
  );

  it.effect("leaves a repository search does not cover to be read on its own", () =>
    Effect.gen(function* () {
      const checks: Array<string> = [];
      const page = { items: [searched("acme/web")], truncated: false };
      const read = yield* providerAnswering({
        pages: [page, page, page],
        covered: (repository) => repository !== "acme/docs",
        checks,
      });
      // Its own read of a text or a cursor is the same search again.
      const cursor = { updatedBefore: "2026-07-02T00:00:00Z", delivered: 1, seenAt: [] };
      expect((yield* read({ ...across, query: "scroll" })).unresolved).toEqual([]);
      expect((yield* read({ ...across, cursor })).unresolved).toEqual([]);
      expect(checks).toEqual([]);
      expect((yield* read(across)).unresolved).toEqual(["acme/docs"]);
    }),
  );

  it.effect("vouches for no silent repository in a truncated first slice", () =>
    Effect.gen(function* () {
      const read = yield* providerAnswering({
        pages: [{ items: [searched("acme/web")], truncated: true }],
        covered: () => true,
      });
      expect((yield* read(across)).unresolved).toEqual(["acme/docs"]);
    }),
  );
});
