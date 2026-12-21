import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { SourceControlProviderKind } from "@t3tools/contracts";

import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import type {
  GitHubHeadWorkflowRuns,
  GitHubPullRequestCore,
  GitHubPullRequestSearchItem,
} from "./gitHubPullRequestJson.ts";
import type { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import { KnownWorkflowRuns } from "./gitHubConditionalChecks.ts";
import { gitHubViewerPermissions, make } from "./GitHubPullRequestProvider.ts";

const mockGitHubPullRequestApi = Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi);
/** The API with a policy that runs every call as it is: these tests map answers, not accounts. */
const mockApi = (
  api: Parameters<typeof mockGitHubPullRequestApi>[0],
  account = () => "fingerprint",
  nextReset = Effect.succeed(Number.POSITIVE_INFINITY),
) =>
  Layer.merge(
    mockGitHubPullRequestApi(api),
    Layer.mock(GitHubRequestPolicy.GitHubRequestPolicy)({
      withRepositoryAccount: (_input, effect) => effect,
      credential: () =>
        Effect.sync(() => ({ token: Redacted.make("token"), fingerprint: account() })),
      nextReset: () => nextReset,
    }),
  );

const headRuns = (
  unfinished: GitHubHeadWorkflowRuns["unfinished"],
): GitHubPullRequestApi.RevalidatedAnswer<GitHubHeadWorkflowRuns> => ({
  value: { unfinished, forPullRequests: [] },
  changedAt: 0,
  charged: true,
  complete: true,
  hourEndsAt: 0,
});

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
          listHeadWorkflowRuns: () => Effect.succeed(headRuns([])),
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

it.effect("adds unstarted same-repository workflow runs as pending, not as approvals", () =>
  Effect.gen(function* () {
    const provider = yield* make;
    const detail = yield* provider.getChangeRequest({
      cwd: "/w",
      repository: "acme/web",
      host: "github.com",
      number: 7,
    });

    expect(detail.workflowApprovalsRequired).toBe(0);
    expect(detail.checks).toEqual([
      ...sameRepositoryChecks,
      {
        name: "CI",
        status: "pending",
        description: "This workflow run has not finished.",
        url: "https://github.com/acme/web/actions/runs/202",
      },
    ]);
  }).pipe(
    Effect.provide(
      mockApi({
        revalidateChecks: (_input, read) => read,
        getPullRequestDetail: () =>
          Effect.succeed({ ...openDetail, isCrossRepository: false, checks: sameRepositoryChecks }),
        // Run 201 is represented by its running job; run 202 is queued before any job exists.
        listHeadWorkflowRuns: () =>
          Effect.succeed(
            headRuns([
              {
                pullRequestNumbers: [],
                id: 201,
                name: "Lint",
                url: "https://github.com/acme/web/actions/runs/201",
              },
              {
                pullRequestNumbers: [],
                id: 202,
                name: "CI",
                url: "https://github.com/acme/web/actions/runs/202",
              },
            ]),
          ),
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

it.effect(
  "finds the runs that wait for approval in the list, unless a gate already knows them",
  () => {
    const gate = { headSha: "abc123", runs: [] };
    const seen: Array<typeof KnownWorkflowRuns.Service> = [];
    let isRefused = false;
    return Effect.gen(function* () {
      const provider = yield* make;
      const read = provider.getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });
      const gated = Effect.provideService(read, KnownWorkflowRuns, gate);
      yield* read;
      yield* gated;
      isRefused = true;
      // Their own request can still answer: it falls back to the user's login, the list does not.
      expect((yield* read).workflowApprovalsRequired).toBe(0);
      expect(seen).toEqual([{ headSha: "abc123", runs: [] }, gate, null]);
      expect(seen[1]).toBe(gate);
    }).pipe(
      Effect.provide(
        mockApi({
          getPullRequestDetail: () => Effect.succeed(openDetail),
          listHeadWorkflowRuns: () =>
            isRefused
              ? Effect.fail(
                  new GitHubRequestPolicy.GitHubApiResponseError({
                    host: "github.com",
                    operation: "listHeadWorkflowRuns",
                    status: 403,
                  }),
                )
              : Effect.succeed(headRuns([])),
          listWorkflowRunsRequiringApproval: () =>
            Effect.map(KnownWorkflowRuns, (known) => {
              seen.push(known);
              return [];
            }),
        }),
      ),
    );
  },
);

describe("held reads", () => {
  const input = { cwd: "/w", repository: "acme/web", host: "github.com", number: 7 };
  const hour = 60 * 60_000;
  const runs = "runs";
  const checkRuns = "commits/abc123/check-runs?per_page=100";
  const paths = [
    "issues/7/events?per_page=100",
    "issues/7",
    "git/ref/heads/main",
    checkRuns,
    "commits/abc123/status?per_page=100",
    runs,
  ];

  /** Charges for an answer that changed since it was asked last, as GitHub does. */
  const fakeHost = (
    checkRunsAre: "readable" | "refused" | "too many" | "missing" = "readable",
    detail: GitHubPullRequestCore = openDetail,
  ) => {
    const seenAt = new Map<string, number>();
    const count = { detail: 0, requests: 0 };
    const state = {
      title: "Pull request 7",
      account: "own",
      refusesApp: false,
      hasRuns: true,
      pointsEndAt: Number.POSITIVE_INFINITY,
    };
    const restEndsAt = (now: number) => (Math.floor(now / hour) + 1) * hour;
    const ask = (path: string) =>
      Effect.gen(function* () {
        yield* Effect.yieldNow;
        if (path === checkRuns && checkRunsAre === "missing") return yield* Effect.never;
        const now = yield* Clock.currentTimeMillis;
        const charged = !seenAt.has(path);
        if (charged) count.requests++;
        if (path === checkRuns && checkRunsAre === "refused") {
          return yield* new GitHubRequestPolicy.GitHubApiResponseError({
            host: input.host,
            operation: "revalidate",
            status: 403,
          });
        }
        if (charged) seenAt.set(path, now);
        return {
          value: 0,
          changedAt: seenAt.get(path)!,
          charged,
          complete: path !== checkRuns || checkRunsAre === "readable",
          hourEndsAt: restEndsAt(now),
        };
      });
    return {
      count,
      state,
      change: (path: string) =>
        Effect.sync(() => {
          seenAt.delete(path);
          state.title = path;
        }),
      layer: mockApi(
        {
          revalidateChecks: (_input, read) => read,
          revalidate: ({ path }) => ask(path.replace("repos/acme/web/", "")),
          listHeadWorkflowRuns: () =>
            state.hasRuns
              ? Effect.map(ask(runs), (answer) => ({ ...answer, value: headRuns([]).value }))
              : Effect.fail(
                  new GitHubRequestPolicy.GitHubApiResponseError({
                    host: input.host,
                    operation: "listHeadWorkflowRuns",
                    status: 502,
                  }),
                ),
          listWorkflowRunsRequiringApproval: () => Effect.succeed([]),
          getPullRequestDetail: () =>
            Effect.sleep("1 second").pipe(
              Effect.andThen(GitHubRequestPolicy.OnAppRefused),
              Effect.tap((refused) => (state.refusesApp ? refused : Effect.void)),
              Effect.map(() => {
                count.detail++;
                return { ...detail, title: state.title };
              }),
            ),
        },
        () => state.account,
        Effect.map(Clock.currentTimeMillis, (now) => Math.min(restEndsAt(now), state.pointsEndAt)),
      ),
    };
  };
  /** What the next poll of a view costs. */
  const poll = Effect.fnUntraced(function* (
    host: ReturnType<typeof fakeHost>,
    read: Effect.Effect<{ readonly title: string }, PullRequestProviderError>,
    seconds = 60,
  ) {
    const before = { ...host.count };
    const polling = yield* read.pipe(
      Effect.provideService(SourceControlRateLimit.ViewPoll, true),
      Effect.delay((seconds - 1) * 1000),
      Effect.forkChild,
    );
    yield* TestClock.adjust(seconds * 1000);
    const { title } = yield* Fiber.join(polling);
    return {
      title,
      detail: host.count.detail - before.detail,
      requests: host.count.requests - before.requests,
    };
  });

  it.effect("costs nothing while nothing moves, and at most one more request per read", () => {
    const host = fakeHost();
    return Effect.gen(function* () {
      const provider = yield* make;
      const read = provider.getChangeRequest(input);
      const polls = [];
      for (let index = 1; index <= 13; index++) {
        polls.push(yield* poll(host, read));
        // The first list of the head's runs, and what each read saves because of that list.
        expect(host.count.requests).toBeLessThanOrEqual(1 + index);
      }
      // The first reads learn the answers. After five minutes one looks for what no answer reports.
      expect(polls.map(({ detail }) => detail)).toEqual([1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 1, 0]);

      for (const path of paths) {
        yield* host.change(path);
        const next = [];
        for (let index = 0; index < 4; index++) next.push(yield* poll(host, read));
        // The read that notices, and the one that confirms it.
        expect(next.map(({ detail }) => detail)).toEqual([1, 1, 0, 0]);
        expect(next.map(({ title }) => title)).toEqual([path, path, path, path]);
        expect(next.map(({ requests }) => requests)).toEqual([1, 0, 0, 0]);
      }

      // The server keeps a detail for a minute. So 45 seconds before GitHub's hour for points ends,
      // and not the one for REST, a view reads in full. An agent right after the end finds that
      // read, and pays nothing in the new hour.
      host.state.pointsEndAt = (yield* Clock.currentTimeMillis) + 105_000;
      expect(yield* poll(host, read)).toMatchObject({ detail: 1, requests: 0 });
      host.state.pointsEndAt = Number.POSITIVE_INFINITY;
      expect(yield* poll(host, read)).toMatchObject({ detail: 0, requests: 0 });

      // What was saved does not pay right before the end of GitHub's hour, when a question could
      // still wait until then, and not in the next one. Only the full read asks for its list.
      const untilTheEnd = (hour - (yield* Clock.currentTimeMillis)) / 1000;
      for (const seconds of [untilTheEnd - 20, 30 * 60]) {
        for (const path of paths) yield* host.change(path);
        expect(yield* poll(host, read, seconds)).toMatchObject({ detail: 1, requests: 1 });
      }
    }).pipe(Effect.provide(host.layer));
  });

  it.effect("shares the answers between the detail and the checks that one event wakes", () => {
    const host = fakeHost();
    return Effect.gen(function* () {
      const provider = yield* make;
      const both = Effect.map(
        Effect.all([provider.getChangeRequest(input), provider.getChangeRequestChecks!(input)], {
          concurrency: 2,
        }),
        ([detail]) => detail,
      );
      for (let index = 1; index <= 7; index++) {
        yield* poll(host, both);
        expect(host.count.requests).toBeLessThanOrEqual(1 + 2 * index);
      }
      expect(yield* poll(host, both)).toMatchObject({ detail: 0, requests: 0 });

      // Fifty of these fill the minute with 300 questions, so the next one reads in full.
      const details = [];
      for (let index = 0; index < 51; index++) details.push((yield* poll(host, both, 1.1)).detail);
      expect(details.findIndex((count) => count > 0)).toBe(50);
      expect((yield* poll(host, both)).detail).toBe(0);
    }).pipe(Effect.provide(host.layer));
  });

  it.effect("reads in full after a write, and when another account can answer", () => {
    const host = fakeHost();
    return Effect.gen(function* () {
      const provider = yield* make;
      const read = provider.getChangeRequest(input);
      const cost = (seconds?: number) =>
        Effect.map(poll(host, read, seconds), ({ detail }) => detail);
      for (let index = 0; index < 7; index++) yield* cost();
      expect(yield* cost()).toBe(0);
      yield* provider.noteWrite!({ repository: "Acme/Web", number: 8 });
      expect(yield* cost()).toBe(0);
      yield* provider.noteWrite!({ repository: "Acme/Web", number: 7 });
      // GitHub can answer the first of these from a copy that is older than the write.
      expect([yield* cost(5), yield* cost(), yield* cost()]).toEqual([1, 1, 0]);

      host.state.account = "another";
      expect(yield* cost()).toBe(1);
      host.state.account = "own";
      expect(yield* cost()).toBe(0);

      // Without its list of runs a read can miss some, so it is not the one to hold.
      host.state.hasRuns = false;
      yield* provider.noteWrite!({ repository: "Acme/Web", number: 7 });
      expect([yield* cost(), yield* cost()]).toEqual([1, 1]);
      host.state.hasRuns = true;
      expect([yield* cost(), yield* cost()]).toEqual([1, 0]);
    }).pipe(Effect.provide(host.layer));
  });

  it.effect.each([
    { read: "the check before a merge", provide: { poll: false } },
    { read: "the poll of a client of another machine", provide: { pinned: true } },
    { read: "an answer for which GitHub refused the app", provide: { refusal: true } },
    { read: "a poll on GitHub Enterprise Server", input: { host: "github.example.com" } },
    { read: "a poll without the right to read checks", checkRunsAre: "refused" as const },
    { read: "a poll with more checks than one page", checkRunsAre: "too many" as const },
    { read: "a poll that misses an answer, nor makes it wait", checkRunsAre: "missing" as const },
    { read: "an unknown merge state", detail: { ...openDetail, mergeability: "unknown" as const } },
  ])("never holds $read", ({ provide, input: other, checkRunsAre, detail }) => {
    const host = fakeHost(checkRunsAre, detail);
    host.state.refusesApp = provide?.refusal === true;
    return Effect.gen(function* () {
      const provider = yield* make;
      let read = provider.getChangeRequest({ ...input, ...other });
      if (provide?.poll === false) {
        read = Effect.provideService(read, SourceControlRateLimit.ViewPoll, false);
      }
      if (provide?.pinned === true) {
        read = Effect.provideService(read, GitHubRequestPolicy.PinnedGitHubCredential, {
          host: input.host,
          token: Redacted.make("token"),
          credentialFingerprint: "another machine",
        });
      }
      for (let index = 0; index < 12; index++) {
        expect((yield* poll(host, read)).detail).toBe(1);
      }
      expect(host.count.requests).toBeLessThanOrEqual(6);
    }).pipe(Effect.provide(host.layer));
  });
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
      const read = yield* providerAnswering({
        pages: [{ items: [searched("acme/web")], truncated: false }],
        covered: (repository) => repository !== "acme/docs",
      });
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
