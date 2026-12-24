import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import { definition } from "../shared/definition.ts";
import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabPullRequestCli from "./GitLabPullRequestCli.ts";
import { make } from "./GitLabPullRequestProvider.ts";

it.effect("reads a merge request from a GitLab installed under a URL prefix", () =>
  Effect.gen(function* () {
    const host = "code.example.com";
    const webUrl = `https://${host}/gitlab/team/subgroup/project`;
    const projects: string[] = [];
    const native = yield* GitLabCli.make.pipe(
      Effect.provide(
        TestSourceControlHost.layer({
          process: {
            run: (input) => {
              const [command, path = ""] = input.args;
              const ok = (stdout: string) =>
                Effect.succeed(TestSourceControlHost.processOutput(stdout));
              if (command === "config") return ok("gitlab\n");
              if (command === "auth")
                return ok(`${host}\n  ✓ REST API Endpoint: https://${host}/gitlab/api/v4/\n`);
              if (command === "repo")
                return ok(
                  JSON.stringify({
                    path_with_namespace: "team/subgroup/project",
                    web_url: webUrl,
                  }),
                );
              if (path === "graphql") return ok(JSON.stringify({ data: { project: null } }));
              const project = /^projects\/([^/?]+)/.exec(path)?.[1];
              if (project !== undefined) projects.push(decodeURIComponent(project));
              if (project !== undefined && project !== "team%2Fsubgroup%2Fproject")
                return Effect.fail(
                  new VcsProcessExitError({
                    operation: input.operation,
                    command: input.command,
                    cwd: input.cwd,
                    exitCode: 1,
                    detail: "404 Project Not Found",
                    failureKind: "not-found",
                  }),
                );
              return ok(
                JSON.stringify(
                  path.includes("merge_requests/")
                    ? {
                        iid: 9,
                        title: "Merge request 9",
                        web_url: `${webUrl}/-/merge_requests/9`,
                        source_branch: "feature",
                        target_branch: "main",
                        created_at: "2026-07-01T00:00:00Z",
                        updated_at: "2026-07-02T00:00:00Z",
                      }
                    : {},
                ),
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
    const link = definition.parseChangeRequestUrl(new URL(`${webUrl}/-/merge_requests/9`));
    assert.isNotNull(link);
    assert.isDefined(provider.getChangeRequestSummary);
    yield* provider
      .getChangeRequestSummary({ cwd: "/repo", host, repository: link.repository, number: 9 })
      .pipe(Effect.ignore);
    expect(projects).toContain("team/subgroup/project");
  }).pipe(Effect.provide(NodeCrypto.layerDigest)),
);

it.effect("reads line counts under a URL prefix, where GraphQL answers a null project", () =>
  Effect.gen(function* () {
    const cli = yield* GitLabPullRequestCli.make.pipe(
      Effect.provide(
        Layer.mock(GitLabCli.GitLabCli)({
          knownProjectPath: ({ repository }) => Effect.succeed(repository),
          projectPath: () => Effect.succeed("team/project"),
          execute: ({ stdin }) =>
            Effect.succeed(
              TestSourceControlHost.processOutput(
                stdin?.includes('"fullPath":"team/project"')
                  ? '{"data":{"project":{"mergeRequests":{"nodes":[{"iid":"9","diffStatsSummary":{"additions":3,"deletions":1}}]}}}}'
                  : '{"data":{"project":null}}',
              ),
            ),
        }),
      ),
    );

    const stats = yield* cli.listMergeRequestStats({
      cwd: "/repo",
      host: "code.example.com",
      changeRequests: [{ repository: "gitlab/team/project", number: 9 }],
    });

    assert.deepStrictEqual(stats, [
      { repository: "gitlab/team/project", number: 9, additions: 3, deletions: 1 },
    ]);
  }).pipe(Effect.provide(NodeCrypto.layerDigest)),
);

const savedReference = {
  cwd: "/repo",
  host: "code.example.com",
  repository: "gitlab/team/project",
  number: 9,
};

/** A GitLab under `/gitlab` that answers 404 for the projects in `missing`. */
const prefixedHost = Effect.fnUntraced(function* (remote: string) {
  const missing = new Set<string>();
  const commands: string[] = [];
  const native = yield* GitLabCli.make.pipe(
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            const [command, path = ""] = input.args;
            const ok = (stdout: string) =>
              Effect.succeed(TestSourceControlHost.processOutput(stdout));
            commands.push([input.command, ...input.args].join(" "));
            if (input.command === "git") return ok(remote);
            if (command === "config") return ok("gitlab\n");
            if (path === "graphql")
              return ok(
                JSON.stringify({
                  data: {
                    project: missing.has(JSON.parse(input.stdin ?? "").variables.fullPath)
                      ? null
                      : {},
                  },
                }),
              );
            const project = decodeURIComponent(/^projects\/([^/?]+)/.exec(path)?.[1] ?? "");
            return missing.has(project)
              ? Effect.fail(
                  new VcsProcessExitError({
                    operation: input.operation,
                    command: input.command,
                    cwd: input.cwd,
                    exitCode: 1,
                    detail: "404 Project Not Found",
                    failureKind: "not-found",
                  }),
                )
              : ok(
                  JSON.stringify({
                    iid: 9,
                    title: project,
                    web_url: `https://code.example.com/gitlab/${project}/-/merge_requests/9`,
                    source_branch: "feature",
                    target_branch: "main",
                    created_at: "2026-07-01T00:00:00Z",
                    updated_at: "2026-07-02T00:00:00Z",
                  }),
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
  return { cli, provider, missing, commands };
});

it.effect.each([
  { when: "the merge request was open", remote: "", opened: true },
  {
    when: "an SSH remote names the project",
    remote: "origin\tgit@code.example.com:gitlab/team/project.git (fetch)\n",
    opened: false,
  },
])("never turns to another project after access is lost when $when", ({ remote, opened }) =>
  Effect.gen(function* () {
    const { cli, missing, commands } = yield* prefixedHost(remote);
    if (opened) {
      yield* cli.getMergeRequestDetail(savedReference);
      // A project GitLab answers for needs no look at glab's settings.
      expect(commands.filter((command) => !command.startsWith("glab api "))).toEqual([]);
    }
    missing.add("gitlab/team/project");
    yield* TestClock.adjust("1 hour");

    const read = yield* cli.getMergeRequestDetail(savedReference).pipe(Effect.result);
    const write = yield* cli
      .commentOnMergeRequest({ ...savedReference, body: "For the first project" })
      .pipe(Effect.result);

    assert.strictEqual(read._tag, "Failure");
    assert.strictEqual(write._tag, "Failure");
    expect(commands.filter((command) => command.includes("projects/team%2Fproject"))).toEqual([]);
  }).pipe(Effect.provide(NodeCrypto.layerDigest)),
);

const SIBLING_REMOTE = "origin\tgit@code.example.com:team/project.git (fetch)\n";

it.effect("refuses writes through a sibling checkout when only a 404 suggests a web path", () =>
  Effect.gen(function* () {
    const { cli, provider, missing, commands } = yield* prefixedHost(SIBLING_REMOTE);
    missing.add("gitlab/team/project");

    const coldPermission = yield* provider.getViewerPermissions(savedReference).pipe(Effect.result);
    const read = yield* cli.getMergeRequestDetail(savedReference);
    commands.length = 0;
    const permission = yield* provider.getViewerPermissions(savedReference).pipe(Effect.result);
    const comment = yield* cli
      .commentOnMergeRequest({ ...savedReference, body: "For the first project" })
      .pipe(Effect.result);
    const deletion = yield* cli
      .runMergeRequestAction({ ...savedReference, action: "delete-branch" })
      .pipe(Effect.result);

    assert.strictEqual(read.title, "team/project");
    assert.strictEqual(coldPermission._tag, "Failure");
    assert.strictEqual(permission._tag, "Failure");
    assert.strictEqual(comment._tag, "Failure");
    assert.strictEqual(deletion._tag, "Failure");
    expect(commands.filter((command) => command.includes("projects/team%2Fproject"))).toEqual([]);
  }).pipe(Effect.provide(NodeCrypto.layerDigest)),
);

it.effect("reads the saved project again once access returns after both lookups failed", () =>
  Effect.gen(function* () {
    const { cli, missing } = yield* prefixedHost(SIBLING_REMOTE);
    missing.add("gitlab/team/project").add("team/project");
    const failed = yield* cli.getMergeRequestDetail(savedReference).pipe(Effect.result);
    missing.clear();

    const read = yield* cli.getMergeRequestDetail(savedReference);

    assert.strictEqual(failed._tag, "Failure");
    assert.strictEqual(read.title, "gitlab/team/project");
  }).pipe(Effect.provide(NodeCrypto.layerDigest)),
);

it.effect("writes to the project an HTTP remote names by its web path", () =>
  Effect.gen(function* () {
    const { cli, provider, missing, commands } = yield* prefixedHost(
      "origin\thttps://code.example.com/gitlab/team/project.git (fetch)\n",
    );
    missing.add("gitlab/team/project");

    yield* provider.getViewerPermissions(savedReference);
    yield* cli.commentOnMergeRequest({ ...savedReference, body: "Hello" });

    expect(commands.at(-1)).toContain("projects/team%2Fproject/merge_requests/9/notes");
  }).pipe(Effect.provide(NodeCrypto.layerDigest)),
);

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
            projectPath: ({ repository }) => Effect.succeed(repository),
            knownProjectPath: ({ repository }) => Effect.succeed(repository),
            confirmProjectPath: () => Effect.void,
            forgetProjectPath: () => Effect.void,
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
