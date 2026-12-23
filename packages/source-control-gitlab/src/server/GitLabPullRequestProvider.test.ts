import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabPullRequestCli from "./GitLabPullRequestCli.ts";
import { make } from "./GitLabPullRequestProvider.ts";

/** Background summary reads wait a moment to share a batch. */
const inBackground = <A, E, R>(read: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(
      read.pipe(Effect.provideService(SourceControlRateLimit.Background, true)),
    );
    yield* TestClock.adjust("10 millis");
    return yield* Fiber.join(fiber);
  });

it.effect.each(["merge"] as const)(
  "keeps reads and %s on the selected host when glab prefers another remote",
  (action) =>
    Effect.gen(function* () {
      const selectedHost = "gitlab.example.test:8443";
      const otherHost = "other.gitlab.example.test";
      const readHosts: string[] = [];
      const mergedHosts: string[] = [];
      const native = yield* GitLabCli.make.pipe(
        Effect.provide(
          TestSourceControlHost.layer({
            process: {
              run: (input) => {
                // glab prefers a remote named `gitlab` to `origin`. The checkout's
                // selected repository must still own every request and mutation.
                const host = input.env?.GITLAB_HOST ?? otherHost;
                const path = input.args[1];
                const mutation =
                  input.args[0] === "mr" || (input.args.includes("POST") && path !== "graphql");
                if (mutation) mergedHosts.push(host);
                else readHosts.push(host);
                const response = mutation
                  ? {}
                  : path === "graphql"
                    ? {
                        data: {
                          project: {
                            mergeRequests: {
                              nodes: [
                                { iid: "7", diffStatsSummary: { additions: 2, deletions: 1 } },
                              ],
                            },
                            mergeRequest: {
                              userPermissions: { adminMergeRequest: true },
                              diffStatsSummary: { fileCount: 1 },
                              diffStats: [{ path: "src/a.ts", additions: 2, deletions: 1 }],
                            },
                          },
                        },
                      }
                    : path?.includes("merge_requests/")
                      ? {
                          iid: 7,
                          title: "Merge request 7",
                          web_url: `https://${host}/acme/web/-/merge_requests/7`,
                          source_branch: "feature",
                          target_branch: "main",
                          created_at: "2026-07-01T00:00:00Z",
                          updated_at: "2026-07-02T00:00:00Z",
                          user: { can_merge: true },
                          diff_refs: {
                            head_sha: "a".repeat(40),
                            base_sha: "b".repeat(40),
                            start_sha: "b".repeat(40),
                          },
                        }
                      : path === "user"
                        ? { username: "reviewer" }
                        : path?.includes("/labels?") || path?.includes("/users?")
                          ? []
                          : { merge_method: "merge", squash_option: "default_off" };
                return Effect.succeed(
                  TestSourceControlHost.processOutput(JSON.stringify(response)),
                );
              },
            },
          }).pipe(Layer.merge(FileSystem.layerNoop({}))),
        ),
      );
      const cli = yield* GitLabPullRequestCli.make.pipe(
        Effect.provideService(GitLabCli.GitLabCli, native),
      );
      const provider = yield* make.pipe(
        Effect.provideService(GitLabPullRequestCli.GitLabPullRequestCli, cli),
      );
      const reference = {
        cwd: "/repo",
        repository: "acme/web",
        host: selectedHost,
        number: 7,
      };
      const detail = yield* provider.getChangeRequest(reference);
      expect({ additions: detail.additions, deletions: detail.deletions }).toEqual({
        additions: 2,
        deletions: 1,
      });
      assert.isDefined(provider.getChangeRequestSummary);
      expect((yield* provider.getChangeRequestSummary(reference)).additions).toBe(2);
      assert.isDefined(provider.listChangeRequestStats);
      expect(
        yield* provider.listChangeRequestStats({ ...reference, changeRequests: [reference] }),
      ).toEqual([{ repository: reference.repository, number: 7, additions: 2, deletions: 1 }]);
      assert.isDefined(provider.getFileStats);
      expect(yield* provider.getFileStats(reference)).toEqual({
        files: [{ path: "src/a.ts", additions: 2, deletions: 1 }],
        truncated: false,
      });
      expect(yield* provider.getViewer(reference)).toBe("reviewer");
      assert.isDefined(provider.listRepositoryLabels);
      yield* provider.listRepositoryLabels(reference);
      assert.isDefined(provider.searchRepositoryAuthors);
      yield* provider.searchRepositoryAuthors(reference);
      yield* provider.runAction({ ...reference, action });

      expect(readHosts).toEqual(Array(action === "merge" ? 15 : 13).fill(selectedHost));
      expect({ url: detail.url, mutatedHosts: mergedHosts }).toEqual({
        url: `https://${selectedHost}/acme/web/-/merge_requests/7`,
        mutatedHosts: [selectedHost],
      });
    }).pipe(Effect.provide(NodeCrypto.layerDigest)),
);

it.effect(
  "reads and retries concrete GitLab jobs on their project and refreshes cached checks",
  () =>
    Effect.gen(function* () {
      const reference = {
        cwd: "/repo",
        repository: "target/web",
        host: "gitlab.example.test:8443",
        number: 7,
      };
      const root = `https://${reference.host}/gitlab`;
      const job = { name: "test / unit", url: `${root}/fork/team/web/-/jobs/11` };
      const external = { name: "test / external", url: `${root}/fork/team/web/-/jobs/15` };
      const long = { name: "large log", url: `${root}/target/web/-/jobs/12`, nativeId: "42/12" };
      const rejected = { name: "denied", url: `${root}/target/web/-/jobs/13`, nativeId: "42/13" };
      const limited = { name: "limited", url: `${root}/target/web/-/jobs/14`, nativeId: "42/14" };
      const empty = { name: "empty log", url: `${root}/target/web/-/jobs/16`, nativeId: "42/16" };
      const unsupported = [
        { name: "stage", url: `${root}/target/web/-/pipelines/9` },
        { name: "external", url: "https://other.example.test/target/web/-/jobs/11" },
        { name: "other port", url: "https://gitlab.example.test/target/web/-/jobs/11" },
        { name: "malformed", url: `${root}/target/%zz/-/jobs/15` },
        { name: "invalid identity", url: job.url, nativeId: "42/11/retry" },
        { name: "no URL", url: null },
      ];
      const commands: Array<{
        readonly host: string | undefined;
        readonly args: ReadonlyArray<string>;
      }> = [];
      let status = "FAILED";
      let jobId = 11;
      const cli = yield* GitLabPullRequestCli.make.pipe(
        Effect.provide(
          Layer.mock(GitLabCli.GitLabCli)({
            execute: (input) => {
              const path = input.args[1] ?? "";
              if (path.includes("/jobs/")) {
                commands.push({ host: input.host, args: input.args });
                const context = {
                  operation: "execute" as const,
                  command: "glab" as const,
                  cwd: input.cwd,
                  cause: null,
                };
                if (path.includes("/jobs/14/")) {
                  return Effect.fail(new GitLabCli.GitLabCliRateLimitError(context));
                }
                if (path.includes("/jobs/13/")) {
                  return Effect.fail(new GitLabCli.GitLabCliCommandError(context));
                }
                if (path.includes("/jobs/16/")) {
                  return Effect.succeed(TestSourceControlHost.processOutput(""));
                }
                if (path.endsWith("/retry")) {
                  status = "PENDING";
                  jobId = 21;
                  return Effect.succeed(
                    TestSourceControlHost.processOutput('{"id":21,"status":"pending"}'),
                  );
                }
                return Effect.succeed({
                  ...TestSourceControlHost.processOutput("first\nsecond\nthird\n"),
                  stdoutTruncated: path.includes("/jobs/12/"),
                });
              }
              if (path === "graphql") {
                return Effect.succeed(
                  TestSourceControlHost.processOutput(
                    JSON.stringify({
                      data: {
                        project: {
                          mergeRequest: input.stdin?.includes("stages(first")
                            ? {
                                headPipeline: {
                                  path: "/gitlab/fork/team/web/-/pipelines/9",
                                  project: { id: "gid://gitlab/Project/42" },
                                  stages: {
                                    nodes: [
                                      {
                                        name: "test",
                                        status,
                                        jobs: {
                                          nodes: [
                                            {
                                              id: `gid://gitlab/Ci::Build/${jobId}`,
                                              name: "unit",
                                              status,
                                              webPath: `/gitlab/fork/team/web/-/jobs/${jobId}`,
                                            },
                                            {
                                              id: "gid://gitlab/GenericCommitStatus/15",
                                              name: "external",
                                              status: "FAILED",
                                              webPath: "/gitlab/fork/team/web/-/jobs/15",
                                            },
                                          ],
                                        },
                                      },
                                    ],
                                  },
                                },
                              }
                            : { userPermissions: { adminMergeRequest: false } },
                        },
                      },
                    }),
                  ),
                );
              }
              return Effect.succeed(
                TestSourceControlHost.processOutput(
                  JSON.stringify({
                    iid: 7,
                    title: "Merge request",
                    web_url: `${root}/target/web/-/merge_requests/7`,
                    source_branch: "feature",
                    target_branch: "main",
                    state: "opened",
                    created_at: "2026-07-01T00:00:00Z",
                    updated_at: "2026-07-02T00:00:00Z",
                    head_pipeline: {
                      id: 9,
                      project_id: 42,
                      status: status.toLowerCase(),
                      web_url: `${root}/fork/team/web/-/pipelines/9`,
                    },
                  }),
                ),
              );
            },
          }),
        ),
      );
      const provider = yield* make.pipe(
        Effect.provideService(GitLabPullRequestCli.GitLabPullRequestCli, cli),
      );
      assert.isDefined(provider.getCheckLogs);
      assert.isDefined(provider.rerunChecks);
      assert.isDefined(provider.getChangeRequestChecks);
      const { checks } = yield* provider.getChangeRequestChecks(reference);
      expect(checks).toMatchObject([
        { ...job, status: "failure", nativeId: "42/11" },
        { ...external, status: "failure" },
      ]);
      const [nativeJob, externalStatus] = checks;
      assert.isDefined(nativeJob);
      assert.isDefined(externalStatus);
      expect(externalStatus).not.toHaveProperty("nativeId");
      const unavailable = [externalStatus, ...unsupported];

      const logs = yield* provider.getCheckLogs({
        ...reference,
        checks: [nativeJob, long, rejected, empty, ...unavailable],
        tailLines: 2,
      });
      expect(logs.slice(0, 4)).toMatchObject([
        { ...job, log: "second\nthird", truncated: true, detail: null },
        {
          name: long.name,
          url: long.url,
          log: "second\nthird",
          truncated: true,
          detail: expect.stringContaining("too large"),
        },
        {
          name: rejected.name,
          url: rejected.url,
          log: null,
          truncated: false,
          detail: expect.stringContaining("failed"),
        },
        {
          name: empty.name,
          url: empty.url,
          log: null,
          truncated: false,
          detail: "GitLab returned an empty log for this job.",
        },
      ]);
      expect(logs.every((log) => !("nativeId" in log))).toBe(true);
      expect(logs.slice(4)).toEqual(
        unavailable.map(({ name, url }) => ({
          name,
          url,
          log: null,
          truncated: false,
          detail: expect.any(String),
        })),
      );

      const reruns = yield* provider.rerunChecks({
        ...reference,
        checks: [nativeJob, { ...nativeJob, url: `${job.url}#trace` }, rejected, ...unavailable],
      });
      expect(reruns.map((item) => item.rerun)).toEqual([
        true,
        true,
        false,
        ...unavailable.map(() => false),
      ]);
      expect(commands.filter(({ args }) => args.includes("POST")).map(({ args }) => args)).toEqual([
        ["api", "projects/42/jobs/11/retry", "--method", "POST"],
        ["api", "projects/42/jobs/13/retry", "--method", "POST"],
      ]);
      expect(
        commands
          .filter(({ args }) => !args.includes("POST"))
          .map(({ args }) => args[1])
          .sort(),
      ).toEqual([
        "projects/42/jobs/11/trace",
        "projects/42/jobs/12/trace",
        "projects/42/jobs/13/trace",
        "projects/42/jobs/16/trace",
      ]);
      expect(commands.every((command) => command.host === reference.host)).toBe(true);
      expect((yield* provider.getChangeRequestChecks(reference)).checks).toMatchObject([
        { ...job, url: `${root}/fork/team/web/-/jobs/21`, status: "pending", nativeId: "42/21" },
        { ...external, status: "failure" },
      ]);

      expect(
        yield* Effect.result(
          provider.getCheckLogs({ ...reference, checks: [limited], tailLines: 2 }),
        ),
      ).toMatchObject({ _tag: "Failure", failure: { reason: "rate-limited" } });
      expect(
        yield* Effect.result(provider.rerunChecks({ ...reference, checks: [limited] })),
      ).toMatchObject({ _tag: "Failure", failure: { reason: "rate-limited" } });
    }).pipe(Effect.provide(NodeCrypto.layerDigest)),
);

describe("getChangeRequest base freshness", () => {
  const detail = {
    number: 7,
    title: "Merge request 7",
    url: "https://gitlab.com/acme/web/-/merge_requests/7",
    author: null,
    headBranch: "feat/page",
    baseBranch: "main",
    state: "open" as const,
    isDraft: false,
    mergeability: "mergeable" as const,
    additions: 0,
    deletions: 0,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-02T00:00:00Z",
    reviewRequestLogins: [],
    labels: [],
    body: "",
    changedFiles: 1,
    mergedAt: null,
    closedAt: null,
    reviewers: [],
    checks: [],
    viewerCanMerge: true,
    reviewerIds: [],
    reviewerUsers: [],
  };

  const readWith = (
    divergence: { readonly divergedCommits?: number },
    stats: GitLabPullRequestCli.GitLabPullRequestCli["Service"]["listMergeRequestStats"] = () =>
      Effect.succeed([]),
  ) =>
    Effect.gen(function* () {
      const provider = yield* make;
      return yield* provider.getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "gitlab.com",
        number: 7,
      });
    }).pipe(
      Effect.provide(
        Layer.mock(GitLabPullRequestCli.GitLabPullRequestCli)({
          getMergeRequestDetail: () => Effect.succeed({ ...detail, ...divergence }),
          getProjectMergeCapabilities: () =>
            Effect.succeed({ merge: true, squash: true, rebase: true }),
          listMergeRequestStats: stats,
        }),
      ),
    );

  it.effect("reads a counted divergence as a branch that has fallen behind", () =>
    Effect.gen(function* () {
      const changeRequest = yield* readWith({ divergedCommits: 3 });

      expect(changeRequest.baseComparison).toBe("behind");
      expect(changeRequest.behindBy).toBe(3);
    }),
  );
});

describe("merge request reads", () => {
  const reference = { cwd: "/w", repository: "acme/web", host: "gitlab.com", number: 7 };
  const detail = {
    number: 7,
    title: "Merge request 7",
    url: "https://gitlab.com/acme/web/-/merge_requests/7",
    author: null,
    headBranch: "feat/page",
    baseBranch: "main",
    state: "open" as const,
    isDraft: false,
    mergeability: "mergeable" as const,
    additions: 0,
    deletions: 0,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-02T00:00:00Z",
    reviewRequestLogins: [],
    labels: [],
    body: "",
    changedFiles: 1,
    mergedAt: null,
    closedAt: null,
    reviewers: [],
    checks: [],
    viewerCanMerge: true,
    reviewerIds: [],
    reviewerUsers: [],
  };

  const countingProvider = Effect.gen(function* () {
    const calls = { detail: 0, mergeCapabilities: 0 };
    const host = { viewerCanMerge: true, isDraft: false, headSha: "a".repeat(40) };
    const provider = yield* make.pipe(
      Effect.provide(
        Layer.mock(GitLabPullRequestCli.GitLabPullRequestCli)({
          listMergeRequestStats: () => Effect.succeed([]),
          getListStates: () => Effect.succeed(new Map()),
          getMergeRequestDetail: (input) =>
            Effect.sync(() => {
              calls.detail += 1;
              return {
                ...detail,
                number: input.number,
                isDraft: host.isDraft,
                viewerCanMerge: host.viewerCanMerge,
                headSha: host.headSha,
              };
            }),
          getProjectMergeCapabilities: () =>
            Effect.sync(() => {
              calls.mergeCapabilities += 1;
              return { merge: true, squash: true, rebase: true };
            }),
          runMergeRequestAction: (input) =>
            Effect.sync(() => {
              if (input.action === "ready") host.isDraft = false;
            }),
          setLabels: () => Effect.void,
        }),
      ),
    );
    const checks = provider.getChangeRequestChecks;
    const forget = provider.forgetChangeRequestReads;
    if (checks === undefined || forget === undefined) {
      return yield* Effect.die("GitLab answers checks and forgets its reads");
    }
    return { provider, checks, forget, calls, host };
  });

  it.effect.each([
    {
      write: "runAction",
      run: (provider: Effect.Success<typeof make>) =>
        provider.runAction({ ...reference, action: "ready" }),
    },
  ])("reads a merge request again after $write", ({ run }) =>
    Effect.gen(function* () {
      const { provider, checks, calls } = yield* countingProvider;

      yield* provider.getChangeRequest(reference);
      yield* run(provider);
      yield* checks(reference);

      expect(calls.detail).toBe(2);
    }),
  );

  it.effect("reads a merge request again in every checkout after a write in one", () =>
    Effect.gen(function* () {
      const { provider, calls, host } = yield* countingProvider;
      const siblingCheckout = {
        cwd: "/other",
        repository: "ACME/Web",
        host: "GitLab.com",
        number: 7,
      };
      const otherRepo = { ...siblingCheckout, repository: "acme/api" };
      const otherMr = { ...siblingCheckout, number: 8 };
      const otherHost = { ...siblingCheckout, host: "other.gitlab.test" };

      host.isDraft = true;
      expect((yield* provider.getChangeRequest(reference)).isDraft).toBe(true);
      expect((yield* provider.getChangeRequest(siblingCheckout)).isDraft).toBe(true);
      expect((yield* provider.getChangeRequest(otherRepo)).isDraft).toBe(true);
      expect((yield* provider.getChangeRequest(otherMr)).isDraft).toBe(true);
      expect((yield* provider.getChangeRequest(otherHost)).isDraft).toBe(true);
      expect(calls.detail).toBe(5);

      yield* provider.runAction({ ...reference, action: "ready" });

      expect((yield* provider.getChangeRequest(siblingCheckout)).isDraft).toBe(false);
      expect((yield* provider.getChangeRequest(reference)).isDraft).toBe(false);
      expect((yield* provider.getChangeRequest(otherRepo)).isDraft).toBe(true);
      expect((yield* provider.getChangeRequest(otherMr)).isDraft).toBe(true);
      expect((yield* provider.getChangeRequest(otherHost)).isDraft).toBe(true);
      expect(calls.detail).toBe(7);
    }),
  );

  it.effect("reads a merge request again once a minute has passed", () =>
    Effect.gen(function* () {
      const { provider, calls } = yield* countingProvider;

      yield* provider.getChangeRequest(reference);
      yield* TestClock.adjust("61 seconds");
      yield* provider.getChangeRequest(reference);

      expect(calls.detail).toBe(2);
    }),
  );

  it.effect("answers viewer permissions and the head from the host, not the page's read", () =>
    Effect.gen(function* () {
      const { provider, host } = yield* countingProvider;

      host.viewerCanMerge = false;
      yield* provider.getChangeRequest(reference);
      host.viewerCanMerge = true;
      const granted = yield* provider.getViewerPermissions(reference);
      host.viewerCanMerge = false;
      host.headSha = "b".repeat(40);
      const revoked = yield* provider.getViewerPermissions(reference);

      expect(granted.actions).toContain("merge");
      expect(revoked.actions).not.toContain("merge");
      expect(revoked.headSha).toBe(host.headSha);
    }),
  );

  it.effect("reads a merge request again once its reads are forgotten", () =>
    Effect.gen(function* () {
      const { provider, checks, forget, calls } = yield* countingProvider;
      const other = { ...reference, repository: "acme/api" };

      yield* provider.getChangeRequest(reference);
      yield* provider.getChangeRequest(other);
      yield* forget({ repository: "ACME/web", number: 7 });
      yield* checks(reference);
      yield* checks(other);
      expect(calls.detail).toBe(3);

      yield* forget({ repository: "acme/web" });
      yield* checks(reference);
      yield* forget();
      yield* checks(other);
      expect(calls.detail).toBe(5);
    }),
  );

  it.effect("reports a merge request the host answers 404 for as not found", () =>
    Effect.gen(function* () {
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(GitLabPullRequestCli.GitLabPullRequestCli)({
            getMergeRequestDetail: () =>
              Effect.fail(
                new GitLabCli.GitLabCliCommandError({
                  operation: "execute",
                  command: "glab",
                  cwd: "/w",
                  cause: new VcsProcessExitError({
                    operation: "GitLabCli.execute",
                    command: "glab",
                    cwd: "/w",
                    exitCode: 1,
                    detail: "glab: 404 Not Found (HTTP 404)",
                    failureKind: "not-found",
                  }),
                }),
              ),
            getProjectMergeCapabilities: () =>
              Effect.succeed({ merge: true, squash: true, rebase: true }),
            listMergeRequestStats: () => Effect.succeed([]),
          }),
        ),
      );

      expect(yield* Effect.result(provider.getChangeRequest(reference))).toMatchObject({
        _tag: "Failure",
        failure: { operation: "getChangeRequest", reason: "not-found" },
      });
    }),
  );
});

describe("optional activity reads", () => {
  const reference = { cwd: "/w", repository: "acme/web", host: "gitlab.com", number: 7 };
  const comment = {
    id: "42",
    kind: "issue-comment" as const,
    author: null,
    body: "Keep this comment",
    createdAt: "2026-07-01T00:00:00Z",
    url: null,
    path: null,
    reviewState: null,
  };
  const commit = {
    oid: "head2",
    messageHeadline: "Keep this commit",
    committedDate: "2026-07-01T00:00:00Z",
  };
  const webUrl = "https://git.acme.dev/acme/web/-/merge_requests/7";
  const currentRefs = { baseSha: "base2", startSha: "start2", headSha: "head2" };
  const reads = {
    getMergeRequestDetail: () =>
      Effect.succeed({
        number: 7,
        title: "Merge request 7",
        url: webUrl,
        author: null,
        headBranch: "feat/page",
        baseBranch: "main",
        state: "open" as const,
        isDraft: false,
        mergeability: "mergeable" as const,
        additions: 0,
        deletions: 0,
        createdAt: "2026-07-01T00:00:00Z",
        updatedAt: "2026-07-02T00:00:00Z",
        reviewRequestLogins: [],
        labels: [],
        body: "",
        changedFiles: 1,
        mergedAt: null,
        closedAt: null,
        reviewers: [],
        checks: [],
        viewerCanMerge: true,
        reviewerIds: [],
        reviewerUsers: [],
        diffRefs: currentRefs,
      }),
    listNotes: () => Effect.succeed({ comments: [comment], truncated: false }),
    listCommits: () => Effect.succeed([commit]),
    listDiscussions: () =>
      Effect.succeed({
        threads: [],
        diffRefsByThreadId: new Map(),
        overviewFindingIds: [],
        truncated: false,
      }),
    listReactions: () =>
      Effect.succeed({
        reactions: [],
        reactionsByNoteId: new Map(),
        editedAtByNoteId: new Map(),
        botLogins: new Set<string>(),
        approvers: new Map([["julius", { login: "Julius", name: null, avatarUrl: null }]]),
        approvalHeadSha: currentRefs.headSha,
      }),
  };
  const context = {
    operation: "execute" as const,
    command: "glab" as const,
    cwd: "/w",
    cause: null,
  };

  it.effect.each([
    {
      operation: "listNotes",
      error: new GitLabCli.GitLabCliAuthenticationError(context),
      reason: "unauthenticated",
    },
  ] as const)(
    "reports $reason instead of successful partial activity",
    ({ operation, error, reason }) =>
      Effect.gen(function* () {
        const provider = yield* make.pipe(
          Effect.provide(
            Layer.mock(GitLabPullRequestCli.GitLabPullRequestCli)({
              ...reads,
              [operation]: () => Effect.fail(error),
            }),
          ),
        );

        expect(yield* Effect.result(provider.getChangeRequestActivity(reference))).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "PullRequestProviderError",
            provider: "gitlab",
            operation: "getChangeRequestActivity",
            reason,
            detail: error.detail,
            cause: error,
          },
        });
      }),
  );

  it.effect("keeps approval history when a push resets only some approvals", () =>
    Effect.gen(function* () {
      let commits = [commit];
      let truncated = false;
      const approvals = ["Julius", "Sasha", "Julius"].map((login, index) => ({
        ...comment,
        id: String(index),
        kind: "review" as const,
        author: { login, name: null, avatarUrl: null },
        body: "",
        reviewState: "APPROVED",
        createdAt: `2026-07-02T00:00:0${index}Z`,
      }));
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(GitLabPullRequestCli.GitLabPullRequestCli)({
            ...reads,
            listNotes: () => Effect.succeed({ comments: approvals, truncated }),
            listCommits: () => Effect.succeed(commits),
          }),
        ),
      );
      const { comments } = yield* provider.getChangeRequestActivity(reference);
      expect(comments).toMatchObject([
        { id: "0", reviewState: "APPROVED", approvalConfirmed: false },
        { id: "1", reviewState: "APPROVED", approvalConfirmed: false },
        { id: "2", reviewState: "APPROVED", approvalConfirmed: true },
      ]);
      truncated = true;
      const partial = yield* provider.getChangeRequestActivity(reference);
      expect(partial.currentApprovers?.map((actor) => actor.login)).toEqual(["Julius"]);
      expect(partial.comments.some((entry) => entry.approvalConfirmed)).toBe(false);
      commits = [commit, { ...commit, oid: "head3" }];
      const moved = yield* provider.getChangeRequestActivity(reference);
      expect(moved.currentApprovers).toBeUndefined();
      truncated = false;
      expect(
        (yield* provider.getChangeRequestActivity(reference)).comments[2]?.approvalConfirmed,
      ).toBe(false);
    }),
  );

  it.effect(
    "turns an open overview discussion into a finding and a thread apart from file threads",
    () =>
      Effect.gen(function* () {
        const finding = { ...comment, id: "10", body: "Mention the flag in the README" };
        const reply = { ...comment, id: "11", body: "Will do" };
        const thread = {
          side: "right",
          isResolved: false,
          isOutdated: false,
          comments: [],
        } as const;
        const provider = yield* make.pipe(
          Effect.provide(
            Layer.mock(GitLabPullRequestCli.GitLabPullRequestCli)({
              ...reads,
              listNotes: () =>
                Effect.succeed({ comments: [comment, finding, reply], truncated: false }),
              listDiscussions: () =>
                Effect.succeed({
                  threads: [
                    { ...thread, id: "overview", path: null, line: null },
                    { ...thread, id: "file", path: "src/a.ts", line: 3 },
                  ],
                  diffRefsByThreadId: new Map(),
                  overviewFindingIds: ["10"],
                  truncated: false,
                }),
            }),
          ),
        );

        const { comments, reviewThreads, overviewThreads } =
          yield* provider.getChangeRequestActivity(reference);

        // Clients that require a thread path must never receive one without it.
        expect(reviewThreads.map(({ id }) => id)).toEqual(["file"]);
        expect(overviewThreads?.map(({ id }) => id)).toEqual(["overview"]);

        expect(comments.map((item) => [item.id, item.kind])).toEqual([
          ["42", "issue-comment"],
          ["10", "review-comment"],
          ["11", "issue-comment"],
        ]);
      }),
  );

  it.effect("marks a thread outdated once the merge request's diff moves past it", () =>
    Effect.gen(function* () {
      let detailReads = 0;
      const thread = (id: string) => ({
        id,
        path: "src/a.ts",
        line: 3,
        side: "right" as const,
        isResolved: false,
        isOutdated: false,
        comments: [],
      });
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(GitLabPullRequestCli.GitLabPullRequestCli)({
            ...reads,
            getMergeRequestDetail: () =>
              Effect.map(reads.getMergeRequestDetail(), (detail) => ({
                ...detail,
                diffRefs: ++detailReads === 1 ? { ...currentRefs, headSha: "head1" } : currentRefs,
              })),
            listDiscussions: () =>
              Effect.succeed({
                threads: [thread("current"), thread("moved"), thread("unplaced")],
                diffRefsByThreadId: new Map([
                  ["current", currentRefs],
                  ["moved", { ...currentRefs, headSha: "head1" }],
                ]),
                overviewFindingIds: [],
                truncated: false,
              }),
          }),
        ),
      );

      const checks = provider.getChangeRequestChecks;
      if (!checks) throw new Error("missing getChangeRequestChecks");
      yield* checks(reference);
      const { reviewThreads } = yield* provider.getChangeRequestActivity(reference);
      expect(reviewThreads.map(({ id, isOutdated }) => [id, isOutdated])).toEqual([
        ["current", false],
        ["moved", true],
        ["unplaced", false],
      ]);
    }),
  );

  it.effect("keeps comments and commits when optional discussions, reactions and links fail", () =>
    Effect.gen(function* () {
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(GitLabPullRequestCli.GitLabPullRequestCli)({
            ...reads,
            listDiscussions: () =>
              Effect.fail(
                new GitLabPullRequestCli.GitLabMergeRequestReadError({
                  command: "glab",
                  cwd: "/w",
                  operation: "listDiscussions",
                  cause: null,
                }),
              ),
            listReactions: () => Effect.fail(new GitLabCli.GitLabCliCommandError(context)),
            getMergeRequestDetail: () => Effect.fail(new GitLabCli.GitLabCliCommandError(context)),
          }),
        ),
      );

      expect(yield* provider.getChangeRequestActivity(reference)).toEqual({
        comments: [{ ...comment, reactions: [] }],
        commentCount: 1,
        commentsTruncated: true,
        reviewThreads: [],
        overviewThreads: [],
        reactions: [],
        commits: [commit],
      });
    }),
  );
});

describe("review decisions", () => {
  const reference = { cwd: "/w", repository: "acme/web", host: "gitlab.com", number: 7 };
  const item = {
    number: 7,
    title: "Merge request 7",
    url: "https://gitlab.com/acme/web/-/merge_requests/7",
    author: null,
    headBranch: "feat/page",
    baseBranch: "main",
    state: "open" as const,
    isDraft: false,
    mergeability: "mergeable" as const,
    additions: 0,
    deletions: 0,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-02T00:00:00Z",
    reviewRequestLogins: [],
    labels: [],
  };
  const detail = {
    ...item,
    body: "",
    changedFiles: 1,
    mergedAt: null,
    closedAt: null,
    reviewers: [],
    checks: [],
    viewerCanMerge: true,
    reviewerIds: [],
    reviewerUsers: [],
  };
  const providerWith = (
    getListStates: GitLabPullRequestCli.GitLabPullRequestCli["Service"]["getListStates"],
    overrides: Partial<GitLabPullRequestCli.GitLabPullRequestCli["Service"]> = {},
  ) =>
    make.pipe(
      Effect.provide(
        Layer.mock(GitLabPullRequestCli.GitLabPullRequestCli)({
          supportsGraphqlList: () => Effect.succeed(false),
          listMergeRequests: () =>
            Effect.succeed({
              items: [item, { ...item, number: 8 }],
              truncated: false,
              cursorAdvance: 2,
            }),
          ...overrides,
          getMergeRequestDetail: () => Effect.succeed(detail),
          getListStates,
          listMergeRequestStats: () =>
            Effect.succeed([{ repository: "acme/web", number: 7, additions: 40, deletions: 2 }]),
        }),
      ),
    );
  const listing = {
    cwd: "/w",
    repository: "acme/web",
    host: "gitlab.com",
    state: "open" as const,
    involvement: "all" as const,
    viewer: "julius",
    limit: 2,
  };

  it.effect(
    "puts GitLab's approval and pipeline state on listed and summarized merge requests",
    () =>
      Effect.gen(function* () {
        const provider = yield* providerWith((input) => {
          expect(input.host).toBe(reference.host);
          return Effect.succeed(
            new Map([
              [7, { reviewDecision: "approved" as const, checksState: "failing" as const }],
              [8, { reviewDecision: null, checksState: null }],
            ]),
          );
        });
        const listed = yield* provider.listChangeRequests(listing);
        assert.isDefined(provider.getChangeRequestSummary);
        const summary = yield* provider.getChangeRequestSummary(reference);

        expect(listed.items.map(({ reviewDecision }) => reviewDecision)).toEqual([
          "approved",
          null,
        ]);
        expect(listed.items.map(({ checksState }) => checksState)).toEqual(["failing", null]);
        expect(summary.reviewDecision).toBe("approved");
        expect(summary.checksState).toBe("failing");
        expect(summary.additions).toBe(40);
        expect(summary.deletions).toBe(2);
      }),
  );

  it.effect(
    "lists through GraphQL where the host takes it, using the states that read carried",
    () =>
      Effect.gen(function* () {
        const graphqlFlags: Array<boolean | undefined> = [];
        let versionReads = 0;
        const providerReading = (
          supportsGraphqlList: Effect.Effect<
            boolean,
            GitLabPullRequestCli.GitLabPullRequestCliError
          >,
        ) =>
          providerWith(() => Effect.die("a GraphQL page carries its own states"), {
            supportsGraphqlList: () => {
              versionReads += 1;
              return supportsGraphqlList;
            },
            listMergeRequests: (input) => {
              graphqlFlags.push(input.graphql);
              return Effect.succeed({
                items: [item],
                truncated: true,
                cursorAdvance: 1,
                resumeAfter: "eyJpZCI6IjcifQ",
                listStates: new Map([
                  [7, { reviewDecision: "changes-requested" as const, checksState: null }],
                ]),
              });
            },
          });
        const listedWith = (
          supportsGraphqlList: Effect.Effect<
            boolean,
            GitLabPullRequestCli.GitLabPullRequestCliError
          >,
        ) =>
          providerReading(supportsGraphqlList).pipe(
            Effect.flatMap((provider) => provider.listChangeRequests(listing)),
          );

        const listed = yield* listedWith(Effect.succeed(true));
        expect(listed).toMatchObject({ resumeAfter: "eyJpZCI6IjcifQ", truncated: true });
        expect(listed).not.toHaveProperty("listStates");
        expect(listed.items[0]?.reviewDecision).toBe("changes-requested");

        // An unreadable version leaves the list on REST rather than failing it, and stays known.
        const unreadable = yield* providerReading(
          Effect.fail(
            new GitLabPullRequestCli.GitLabMergeRequestReadError({
              command: "glab",
              cwd: "/w",
              operation: "supportsGraphqlList",
              cause: null,
            }),
          ),
        );
        versionReads = 0;
        yield* unreadable.listChangeRequests(listing);
        yield* unreadable.listChangeRequests(listing);
        expect(graphqlFlags).toEqual([true, false, false]);
        expect(versionReads).toBe(1);
      }),
  );

  it.effect.each([
    {
      failure: "a failed read",
      error: new GitLabPullRequestCli.GitLabMergeRequestReadError({
        command: "glab",
        cwd: "/w",
        operation: "getListStates",
        cause: null,
      }),
    },
  ])("keeps rows and summaries with an unknown decision after $failure", ({ error }) =>
    Effect.gen(function* () {
      const provider = yield* providerWith(() => Effect.fail(error));
      const listed = yield* provider.listChangeRequests(listing);
      assert.isDefined(provider.getChangeRequestSummary);
      const summary = yield* provider.getChangeRequestSummary(reference);

      expect(listed.items.map(({ reviewDecision }) => reviewDecision)).toEqual([
        undefined,
        undefined,
      ]);
      expect(summary.reviewDecision).toBeUndefined();
    }),
  );
});

it.effect(
  "reads one project's summaries together, and alone only what the batch cannot settle",
  () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const row = (iid: number, mergeStatus: string) => ({
        iid,
        title: `Merge request ${iid}`,
        web_url: `https://gitlab.com/acme/web/-/merge_requests/${iid}`,
        source_branch: `feature-${iid}`,
        target_branch: "main",
        state: "opened",
        merge_status: mergeStatus,
        created_at: "2026-07-01T00:00:00.123Z",
        updated_at: "2026-07-02T00:00:00.456Z",
      });
      const cli = yield* GitLabPullRequestCli.make.pipe(
        Effect.provide(
          Layer.mock(GitLabCli.GitLabCli)({
            execute: (input) => {
              const path = input.args[1] ?? "";
              requests.push(path);
              const response =
                path === "graphql"
                  ? {
                      data: {
                        metadata: { enterprise: true },
                        project: {
                          mergeRequests: {
                            nodes: [1, 2].map((iid) => ({
                              iid: String(iid),
                              approved: true,
                              approvedBy: { nodes: [{ username: "reviewer" }] },
                              headPipeline: { status: "SUCCESS" },
                              diffStatsSummary: { additions: iid, deletions: 0, fileCount: 3 },
                            })),
                          },
                        },
                      },
                    }
                  : path.includes("merge_requests/2?")
                    ? { ...row(2, "cannot_be_merged"), has_conflicts: true }
                    : [row(1, "can_be_merged"), row(2, "cannot_be_merged_recheck")];
              return Effect.succeed(TestSourceControlHost.processOutput(JSON.stringify(response)));
            },
          }),
        ),
      );
      const provider = yield* make.pipe(
        Effect.provideService(GitLabPullRequestCli.GitLabPullRequestCli, cli),
      );
      const read = provider.getChangeRequestSummary;
      assert.isDefined(read);

      const summaries = yield* inBackground(
        Effect.forEach(
          [1, 2],
          (number) => read({ cwd: "/repo", repository: "acme/web", host: "gitlab.com", number }),
          { concurrency: "unbounded" },
        ),
      );

      expect(summaries).toMatchObject([
        {
          number: 1,
          updatedAt: "2026-07-02T00:00:00.456Z",
          mergeability: "mergeable",
          reviewDecision: "approved",
          checksState: "passing",
          additions: 1,
          changedFiles: 3,
        },
        { number: 2, mergeability: "conflicting", additions: 2, changedFiles: 3 },
      ]);
      expect(requests.toSorted()).toEqual([
        "graphql",
        "projects/acme%2Fweb/merge_requests/2?include_diverged_commits_count=true",
        "projects/acme%2Fweb/merge_requests?iids[]=1&iids[]=2&state=all&per_page=100",
      ]);
    }).pipe(Effect.provide(NodeCrypto.layerDigest)),
);

it.effect("puts off background summaries across projects before a panel's quota is gone", () =>
  Effect.gen(function* () {
    let remaining = 40;
    let sent = 0;
    const cli = yield* GitLabPullRequestCli.make.pipe(
      Effect.provide(
        Layer.mock(GitLabCli.GitLabCli)({
          execute: (input) =>
            Effect.sync(() => {
              sent += 1;
              remaining -= 1;
              const path = input.args[1] ?? "";
              const body =
                path === "graphql"
                  ? {
                      data: {
                        project: {
                          mergeRequests: {
                            nodes: [
                              {
                                iid: "1",
                                diffStatsSummary: { additions: 1, deletions: 0, fileCount: 1 },
                              },
                            ],
                          },
                        },
                      },
                    }
                  : [
                      {
                        iid: 1,
                        title: "Merge request 1",
                        web_url: "https://gitlab.com/acme/web/-/merge_requests/1",
                        source_branch: "feature",
                        target_branch: "main",
                        merge_status: "can_be_merged",
                        created_at: "2026-07-01T00:00:00Z",
                        updated_at: "2026-07-02T00:00:00Z",
                      },
                    ];
              const headers = [
                "HTTP/2.0 200 OK",
                "Date: Thu, 01 Jan 2026 00:00:00 GMT\r",
                "Ratelimit-Limit: 100\r",
                `Ratelimit-Remaining: ${remaining}\r`,
                `Ratelimit-Reset: ${Date.parse("2026-01-01T00:00:30Z") / 1_000}\r`,
                "\r",
              ].join("\n");
              const stdout = input.args.includes("--include")
                ? `${headers}\n${JSON.stringify(body)}`
                : JSON.stringify(body);
              return TestSourceControlHost.processOutput(stdout);
            }),
        }),
      ),
    );
    const provider = yield* make.pipe(
      Effect.provideService(GitLabPullRequestCli.GitLabPullRequestCli, cli),
    );
    const read = provider.getChangeRequestSummary;
    assert.isDefined(read);
    const sweep = inBackground(
      Effect.forEach(
        Array.from({ length: 18 }, (_, index) => index),
        (index) =>
          Effect.result(
            read({ cwd: `/${index}`, repository: `acme/${index}`, host: "gitlab.com", number: 1 }),
          ),
        { concurrency: "unbounded" },
      ),
    );

    const results = yield* sweep;
    expect(remaining).toBeGreaterThanOrEqual(23);
    expect(results.filter(({ _tag }) => _tag === "Success").length).toBeGreaterThan(0);
    const deferred = results.find((result) => result._tag === "Failure");
    // `rateLimitResource` keeps the deferral from pausing the host's other reads.
    expect(deferred).toMatchObject({
      failure: { reason: "rate-limited", rateLimitResource: "background" },
    });

    // Another background read waits for the reset without a request.
    const before = sent;
    yield* sweep;
    expect(sent).toBe(before);
    yield* TestClock.adjust("30 seconds");
    remaining = 100;
    expect((yield* sweep).every(({ _tag }) => _tag === "Success")).toBe(true);
  }).pipe(Effect.provide(NodeCrypto.layerDigest)),
);
