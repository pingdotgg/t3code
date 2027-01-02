import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, afterEach, expect, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabIssueTracker from "./GitLabIssueTracker.ts";

const mockedRun = vi.fn<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>();
const noRemotes = { remotes: TestSourceControlHost.gitRemotes([]) };
const layer = it.layer(
  GitLabCli.layer.pipe(
    Layer.provide(TestSourceControlHost.layer({ git: noRemotes, process: { run: mockedRun } })),
    Layer.provideMerge(NodeServices.layer),
  ),
);

function processOutput(stdout: string): SourceControlHost.SourceControlProcessOutput {
  return {
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout,
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

const splitWebHost = "gitlab.example.test:8443";
const splitCliHost = "GitLab-SSH.example.test";
const splitMrPath = "/team/repo/-/merge_requests/42";

const makeSplitHostCli = (
  configFor: (host: string, attempt: number, key: string) => string | null,
  remotes = TestSourceControlHost.gitRemotes([`git@${splitCliHost}:team/repo.git`]),
) =>
  Effect.gen(function* () {
    const configHosts: string[] = [];
    const runs: SourceControlHost.SourceControlProcessInput[] = [];
    const glab = yield* GitLabCli.make.pipe(
      Effect.provide(
        TestSourceControlHost.layer({
          git: { remotes },
          process: {
            run: (input) => {
              if (input.command === "git") {
                return Effect.succeed(
                  processOutput(`origin\tgit@${splitCliHost}:team/repo.git (fetch)\n`),
                );
              }
              if (input.args[0] !== "config") {
                runs.push(input);
                if (input.args[1] === "projects/7") {
                  return Effect.succeed(
                    processOutput('{"id":7,"path_with_namespace":"alice/repo"}'),
                  );
                }
                if (input.args[1] === "projects/team%2Frepo") {
                  return Effect.succeed(
                    processOutput(
                      JSON.stringify({
                        path_with_namespace: "team/repo",
                        web_url: `https://${splitWebHost}/team/repo`,
                        http_url_to_repo: `https://${splitWebHost}/team/repo.git`,
                        ssh_url_to_repo: `git@${splitCliHost}:team/repo.git`,
                      }),
                    ),
                  );
                }
                return Effect.succeed(
                  processOutput(
                    JSON.stringify({
                      iid: 42,
                      title: "Split-host MR",
                      web_url: `https://${splitWebHost}${splitMrPath}`,
                      target_branch: "main",
                      source_branch: "feature/mr",
                      source_project_id: 7,
                      target_project_id: 8,
                    }),
                  ),
                );
              }
              const host = input.args[4] ?? "";
              configHosts.push(host);
              const stdout = configFor(host, configHosts.length, input.args[2] ?? "");
              return stdout === null
                ? Effect.fail(
                    new VcsProcessExitError({
                      operation: input.operation,
                      command: input.command,
                      cwd: input.cwd,
                      exitCode: 1,
                      detail: "Host configuration is unavailable.",
                      failureKind: "command-failed",
                    }),
                  )
                : Effect.succeed(processOutput(stdout));
            },
          },
        }).pipe(Layer.merge(FileSystem.layerNoop({}))),
      ),
    );
    return { glab, configHosts, runs };
  });

it.effect("opens a merge request on a split host through the glab login host", () =>
  Effect.gen(function* () {
    const { glab, runs } = yield* makeSplitHostCli((host) =>
      host === splitCliHost ? `${splitWebHost}\n` : "",
    );
    const reference = `https://${splitWebHost}${splitMrPath}`;
    const result = yield* glab.getMergeRequest({ cwd: "/repo", reference });
    assert.strictEqual(result.url, reference);
    assert.strictEqual(result.headRepositoryNameWithOwner, "alice/repo");
    assert.strictEqual(runs[0]?.env?.GITLAB_HOST, splitCliHost);
    assert.strictEqual(runs[0]?.args.at(-1), `https://${splitCliHost}${splitMrPath}`);
    assert.deepStrictEqual(runs[1]?.args, ["api", "projects/7"]);
    assert.strictEqual(runs[1]?.env?.GITLAB_HOST, splitCliHost);
  }),
);

it.effect("uses the mapped login for a repository URL without forwarding the default token", () =>
  Effect.gen(function* () {
    const { glab, runs } = yield* makeSplitHostCli(() => splitWebHost).pipe(
      Effect.provideService(HostProcess.Environment, {
        GITLAB_HOST: splitCliHost,
        GITLAB_TOKEN: "default-host-token",
      }),
    );
    const repository = `https://${splitWebHost}/team/repo`;
    const result = yield* glab.getRepositoryCloneUrls({ cwd: "/repo", repository });
    assert.strictEqual(result.url, repository);
    assert.strictEqual(result.sshUrl, `git@${splitCliHost}:team/repo.git`);
    assert.strictEqual(runs[0]?.env?.GITLAB_HOST, splitCliHost);
    assert.strictEqual(runs[0]?.env?.GITLAB_TOKEN, "");
  }),
);

it.effect("retries remote discovery after a transient Git failure", () =>
  Effect.gen(function* () {
    const remotes = vi
      .fn(TestSourceControlHost.gitRemotes([`git@${splitCliHost}:team/repo.git`]))
      .mockReturnValueOnce(
        Effect.fail(
          new VcsProcessExitError({
            operation: "remotes",
            command: "git",
            cwd: "/repo",
            exitCode: 1,
            detail: "Remotes unavailable.",
            failureKind: "command-failed",
          }),
        ),
      );
    const { glab } = yield* makeSplitHostCli(
      (host) => (host === splitCliHost ? splitWebHost : ""),
      remotes,
    );
    const input = { cwd: "/repo", host: splitWebHost };
    assert.strictEqual((yield* glab.resolveHost(input)).cliHost, splitWebHost);
    assert.strictEqual((yield* glab.resolveHost(input)).cliHost, splitCliHost);
  }),
);

it.effect("retries the primary login after temporarily using a second matching remote", () =>
  Effect.gen(function* () {
    const { glab } = yield* makeSplitHostCli(
      (_, attempt) => (attempt === 1 ? null : splitWebHost),
      TestSourceControlHost.gitRemotes([
        `git@${splitCliHost}:team/repo.git`,
        "https://GitLab.Backup.Test:08443/team/repo.git",
      ]),
    );
    const input = { cwd: "/repo", host: splitWebHost };
    assert.strictEqual((yield* glab.resolveHost(input)).cliHost, "GitLab.Backup.Test:8443");
    assert.strictEqual((yield* glab.resolveHost(input)).cliHost, splitCliHost);
  }),
);

it.effect.each([
  {
    name: "maps the web host to the login host whose api_host names it",
    api: splitWebHost,
    requested: splitWebHost,
    expected: [splitCliHost, splitCliHost],
    lookups: 1,
  },
  {
    name: "keeps port 443 on an HTTP API host",
    api: "gitlab.example.test:443",
    protocol: "http",
    requested: "gitlab.example.test:443",
    expected: [splitCliHost, splitCliHost],
    lookups: 2,
  },
  {
    name: "drops port 80 on an HTTP API host",
    api: "gitlab.example.test:80",
    protocol: "http",
    requested: "gitlab.example.test",
    expected: [splitCliHost, splitCliHost],
    lookups: 2,
  },
  {
    name: "drops port 443 on an HTTPS API host",
    api: "gitlab.example.test:443",
    protocol: "https",
    requested: "gitlab.example.test",
    expected: [splitCliHost, splitCliHost],
    lookups: 2,
  },
  {
    name: "keeps a requested login host over another remote's api_host alias",
    api: "login-b.example.test",
    requested: "login-b.example.test",
    remotes: [`git@${splitCliHost}:team/repo.git`, "git@login-b.example.test:team/repo.git"],
    expected: ["login-b.example.test", "login-b.example.test"],
    lookups: 1,
  },
  {
    name: "leaves a host no login maps to",
    api: splitWebHost,
    requested: "other.example.test",
    expected: ["other.example.test", "other.example.test"],
    lookups: 2,
  },
  {
    name: "ignores an api_host that carries credentials",
    api: `https://user:password@${splitWebHost}`,
    requested: splitWebHost,
    expected: [splitWebHost, splitWebHost],
    lookups: 2,
  },
  {
    name: "retries a lookup that failed instead of caching the fallback",
    api: splitWebHost,
    requested: splitWebHost,
    failFirst: true,
    expected: [splitWebHost, splitCliHost],
    lookups: 3,
  },
])("$name", ({ api, requested, expected, lookups, ...scenario }) =>
  Effect.gen(function* () {
    const { glab, configHosts, runs } = yield* makeSplitHostCli(
      (host, attempt, key) => {
        if ("failFirst" in scenario && attempt === 1) return null;
        if (key === "api_protocol" && "protocol" in scenario) return scenario.protocol;
        return host === splitCliHost ? `${api}\n` : "";
      },
      "remotes" in scenario ? TestSourceControlHost.gitRemotes(scenario.remotes) : undefined,
    );
    yield* glab.execute({ cwd: "/repo", host: requested, args: ["api", "user"] });
    yield* glab.execute({ cwd: "/repo", host: requested, args: ["api", "user"] });
    assert.deepStrictEqual(
      runs.map((input) => input.env?.GITLAB_HOST),
      expected,
    );
    assert.strictEqual(configHosts.length, lookups);
  }),
);

afterEach(() => {
  mockedRun.mockReset();
});

layer("GitLabCli.layer", (it) => {
  it.effect("parses merge request view output", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            JSON.stringify({
              iid: 42,
              title: "Add MR thread creation",
              web_url: "https://gitlab.com/pingdotgg/t3code/-/merge_requests/42",
              target_branch: "main\u00a0",
              source_branch: "feature/mr-threads\u00a0",
              sha: "a".repeat(40),
              state: "closed",
              closed_at: "2026-08-23T10:00:00Z",
              source_project_id: 101,
              target_project_id: 100,
              source_project: {
                path_with_namespace: "octocat/t3code",
              },
            }),
          ),
        ),
      );

      const glab = yield* GitLabCli.GitLabCli;
      const result = yield* glab.getMergeRequest({
        cwd: "/repo",
        reference: "#42\u00a0",
      });

      assert.deepStrictEqual(result, {
        number: 42,
        title: "Add MR thread creation",
        url: "https://gitlab.com/pingdotgg/t3code/-/merge_requests/42",
        baseRefName: "main\u00a0",
        headRefName: "feature/mr-threads\u00a0",
        headSha: "a".repeat(40),
        state: "closed",
        closedAt: "2026-08-23T10:00:00Z",
        mergedAt: null,
        isCrossRepository: true,
        headRepositoryNameWithOwner: "octocat/t3code",
        headRepositoryOwnerLogin: "octocat",
      });
      expect(mockedRun).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "glab",
          cwd: "/repo",
          args: ["mr", "view", "--output", "json", "--", "42"],
        }),
      );
      const classifyFailure = mockedRun.mock.calls.at(-1)?.[0].classifyFailure;
      assert.strictEqual(
        classifyFailure?.(
          "x gitlab.example.test has not been authenticated with glab. Run `glab auth login`",
        ),
        "authentication",
      );
      assert.strictEqual(
        classifyFailure?.(
          'Failed to get merge request 42: oauth2: "invalid_grant" "The provided authorization grant is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client."',
        ),
        "authentication",
      );
      assert.strictEqual(classifyFailure?.("glab: 404 Project Not Found (HTTP 404)"), "not-found");
      assert.strictEqual(classifyFailure?.("glab: HTTP 404"), "not-found");
      // GitLab's REST and GraphQL search limits, as glab prints them: neither names HTTP 429.
      for (const refusal of [
        "glab: map[message:map[error:This endpoint has been requested too many times. Try again later.]]",
        "glab: This endpoint has been requested with the search argument too many times. Try again later.",
      ]) {
        assert.strictEqual(classifyFailure?.(refusal), "rate-limited");
      }
      assert.strictEqual(
        classifyFailure?.(
          'Get "https://127.0.0.1:1/api/v4/projects/team404%2Frepo/merge_requests/404": dial tcp 127.0.0.1:1: connect: connection refused',
        ),
        null,
      );
    }),
  );

  // A strictly confined glab (Snap) has a private /tmp, so it cannot open the server's body file.
  it.effect("sends the merge request description to glab on stdin, not as a file path", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bodyDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-gitlab-mr-body-" });
      const bodyFile = path.join(bodyDir, "t3code-pr-body.md");
      yield* fileSystem.writeFileString(bodyFile, "## Summary\n\nFixes the thing.\n");
      mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("{}")));

      const glab = yield* GitLabCli.GitLabCli;
      const created = yield* glab.createMergeRequest({
        cwd: "/repo",
        baseBranch: "main",
        headSelector: "feature/mr",
        title: "Add MR",
        bodyFile,
      });

      assert.isUndefined(created);
      const call = mockedRun.mock.calls.at(-1)?.[0];
      expect(call?.args.join(" ")).not.toContain(bodyFile);
      expect(call?.args).toContain("description=@-");
      assert.strictEqual(call?.stdin, "## Summary\n\nFixes the thing.\n");
    }).pipe(Effect.scoped),
  );

  it.effect("skips invalid entries when parsing MR lists", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            JSON.stringify([
              {
                iid: 0,
                title: "invalid",
                web_url: "https://gitlab.com/pingdotgg/t3code/-/merge_requests/0",
                target_branch: "main",
                source_branch: "feature/invalid",
              },
              {
                iid: 43,
                title: "  Valid MR  ",
                web_url: " https://gitlab.com/pingdotgg/t3code/-/merge_requests/43 ",
                target_branch: " main ",
                source_branch: " feature/mr-list ",
                state: "merged",
                merged_at: "2026-08-23T11:00:00Z",
              },
            ]),
          ),
        ),
      );

      const glab = yield* GitLabCli.GitLabCli;
      const result = yield* glab.listMergeRequests({
        cwd: "/repo",
        headSelector: "feature/mr-list",
        state: "all",
      });

      assert.deepStrictEqual(result, [
        {
          number: 43,
          title: "Valid MR",
          url: "https://gitlab.com/pingdotgg/t3code/-/merge_requests/43",
          baseRefName: "main",
          headRefName: "feature/mr-list",
          state: "merged",
          closedAt: null,
          mergedAt: "2026-08-23T11:00:00Z",
        },
      ]);
      expect(mockedRun).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "glab",
          cwd: "/repo",
          args: [
            "mr",
            "list",
            "--source-branch",
            "feature/mr-list",
            "--all",
            "--per-page",
            "20",
            "--output",
            "json",
          ],
        }),
      );
    }),
  );

  it.effect("lists another project's MRs through the checkout's host", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("[]")));
      const glab = yield* GitLabCli.GitLabCli;
      yield* glab.listMergeRequests({
        cwd: "/repo",
        headSelector: "feature/fork-work",
        state: "all",
        repository: "you/repo",
      });
      expect(mockedRun).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          args: [
            "api",
            "projects/you%2Frepo/merge_requests?source_branch=feature%2Ffork-work&state=all&per_page=20&page=1",
          ],
        }),
      );
    }),
  );

  it.effect("creates same-project MRs without a repository lookup, drafts by title prefix", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const bodyFile = yield* fileSystem.makeTempFileScoped({ prefix: "t3-gitlab-mr-body-" });
      mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("{}")));
      const glab = yield* GitLabCli.GitLabCli;
      yield* glab.createMergeRequest({
        cwd: "/repo",
        baseBranch: "main",
        headSelector: "feature/fix",
        title: "Fix remote flow",
        bodyFile,
      });
      expect(mockedRun).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          args: [
            "api",
            "--method",
            "POST",
            "projects/:fullpath/merge_requests",
            "--raw-field",
            "source_branch=feature/fix",
            "--raw-field",
            "target_branch=main",
            "--raw-field",
            "title=Fix remote flow",
            "--field",
            "description=@-",
          ],
        }),
      );

      const draftTitle = (title: string) =>
        Effect.gen(function* () {
          mockedRun.mockClear();
          mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("{}")));
          yield* glab.createMergeRequest({
            cwd: "/repo",
            baseBranch: "main",
            headSelector: "feature/fix",
            title,
            bodyFile,
            draft: true,
          });
          return mockedRun.mock.calls[0]?.[0].args.find((arg) => arg.startsWith("title="));
        });
      expect(yield* draftTitle("Fix remote flow")).toBe("title=Draft: Fix remote flow");
      expect(yield* draftTitle("draft: Fix remote flow")).toBe("title=draft: Fix remote flow");
      expect(yield* draftTitle("[Draft] Fix remote flow")).toBe("title=[Draft] Fix remote flow");
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { repository: "group/project", args: ["api", "projects/group%2Fproject"], env: {} },
    {
      repository: "https://gitlab.example.com:8443/group/sub/project.git",
      args: ["api", "projects/group%2Fsub%2Fproject"],
      // The environment token is the default host's login, not this host's.
      env: {
        GITLAB_HOST: "gitlab.example.com:8443",
        GITLAB_TOKEN: "",
        GITLAB_ACCESS_TOKEN: "",
        OAUTH_TOKEN: "",
      },
    },
  ])("looks up $repository by its project path", ({ repository, args, env }) =>
    Effect.gen(function* () {
      if ("GITLAB_HOST" in env) mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("")));
      mockedRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            JSON.stringify({
              path_with_namespace: "group/project",
              web_url: "https://sourcecontrol.example.com/group/project",
              http_url_to_repo: "https://sourcecontrol.example.com/group/project.git",
              ssh_url_to_repo: "git@sourcecontrol.example.com:group/project.git",
            }),
          ),
        ),
      );

      const glab = yield* GitLabCli.GitLabCli;
      yield* glab.getRepositoryCloneUrls({ cwd: "/repo", repository });

      expect(mockedRun).toHaveBeenCalledWith(
        expect.objectContaining({ command: "glab", args, env }),
      );
    }),
  );

  it.effect.each([
    { host: "gitlab.com", withheld: {} },
    {
      host: "gitlab.example.com",
      withheld: { GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" },
    },
  ])(
    "sends the environment token to a project on $host only when it is glab's default host",
    ({ host, withheld }) =>
      Effect.gen(function* () {
        mockedRun
          .mockReturnValueOnce(Effect.succeed(processOutput("")))
          .mockReturnValueOnce(Effect.succeed(processOutput("{}")));

        const glab = yield* GitLabCli.GitLabCli;
        yield* glab.execute({ cwd: "/repo", host, args: ["api", "user"] });

        expect(mockedRun).toHaveBeenCalledWith(
          expect.objectContaining({
            args: ["api", "user"],
            env: { GITLAB_HOST: host, ...withheld },
          }),
        );
      }),
  );

  it.effect.each([
    { remote: "git@gitlab.com:group/project.git", reference: "42", withheld: {} },
    {
      remote: "https://gitlab.example.com/group/project.git",
      reference: "42",
      withheld: { GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" },
    },
    {
      remote: "git@gitlab.com:group/project.git",
      reference: "https://gitlab.example.com/group/project/-/merge_requests/42",
      withheld: {
        GITLAB_HOST: "gitlab.example.com",
        GITLAB_TOKEN: "",
        GITLAB_ACCESS_TOKEN: "",
        OAUTH_TOKEN: "",
      },
    },
  ])(
    "keeps the environment token from the host glab picks for $reference in a $remote checkout",
    ({ remote, reference, withheld }) =>
      Effect.gen(function* () {
        const environments: Array<unknown> = [];
        const glab = yield* GitLabCli.make.pipe(
          Effect.provide(
            TestSourceControlHost.layer({
              git: noRemotes,
              process: {
                run: (input) => {
                  if (input.command === "git")
                    return Effect.succeed(processOutput(`origin\t${remote} (fetch)\n`));
                  if (input.args[0] === "config") return Effect.succeed(processOutput(""));
                  environments.push(input.env);
                  return Effect.succeed(processOutput("{}"));
                },
              },
            }),
          ),
          Effect.provideService(HostProcess.Environment, { GITLAB_TOKEN: "default-host-token" }),
        );
        yield* glab.checkoutMergeRequest({ cwd: "/repo", reference });

        assert.deepStrictEqual(environments, [withheld]);
      }),
  );

  it.effect.each([
    { saved: "with and without its port", exactToken: "exact", host: "gitlab.example.com:8080" },
    { saved: "without its port", exactToken: "", host: "gitlab.example.com" },
  ])("uses the login saved $saved and withholds the default host's token", ({ exactToken, host }) =>
    Effect.gen(function* () {
      const environments: Array<unknown> = [];
      const config = JSON.stringify({
        hosts: {
          "gitlab.example.com:8080": { token: exactToken },
          "gitlab.example.com": { token: "portless", api_host: "gitlab.example.com:8080" },
        },
      });
      const cli = yield* GitLabCli.make.pipe(
        Effect.provide(
          Layer.merge(
            TestSourceControlHost.layer({
              process: {
                run: (input) => {
                  environments.push(input.env);
                  return Effect.succeed(processOutput(JSON.stringify({ username: "octocat" })));
                },
              },
            }),
            FileSystem.layerNoop({ readFileString: () => Effect.succeed(config) }),
          ),
        ),
        Effect.provideService(HostProcess.Environment, {
          GITLAB_HOST: "gitlab.example.com",
          GITLAB_TOKEN: "default-host-token",
        }),
      );
      const tracker = yield* GitLabIssueTracker.make.pipe(
        Effect.provideService(GitLabCli.GitLabCli, cli),
      );
      yield* tracker.getViewer({ cwd: "/repo", host: "gitlab.example.com:8080" });

      assert.deepStrictEqual(environments, [
        { GITLAB_HOST: host, GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" },
      ]);
    }),
  );

  it.effect.each([
    { remote: "git@Work:acme/docs.git", apiHost: "gitlab.example.com", host: "work" },
    { remote: "git@Work:acme/docs.git", apiHost: "gitlab.example.com:8080", host: undefined },
    {
      remote: "https://gitlab.example.com/acme/docs",
      apiHost: "gitlab.example.com",
      host: undefined,
    },
  ])("asks $host for issues of $remote when the alias login is for $apiHost", (scenario) =>
    Effect.gen(function* () {
      const hosts: Array<string | undefined> = [];
      const config = JSON.stringify({
        hosts: { work: { token: "alias", api_host: scenario.apiHost } },
      });
      const cli = yield* GitLabCli.make.pipe(
        Effect.provide(
          Layer.merge(
            TestSourceControlHost.layer({
              process: {
                run: (input) => {
                  if (input.command === "git") {
                    return Effect.succeed(
                      processOutput(
                        `backup\tgit@Other:acme/docs.git (fetch)\norigin\t${scenario.remote} (fetch)\n`,
                      ),
                    );
                  }
                  hosts.push(input.env?.GITLAB_HOST);
                  return Effect.succeed(processOutput(JSON.stringify({ username: "octocat" })));
                },
              },
            }),
            FileSystem.layerNoop({ readFileString: () => Effect.succeed(config) }),
          ),
        ),
        Effect.provideService(HostProcess.Environment, {}),
      );
      const tracker = yield* GitLabIssueTracker.make.pipe(
        Effect.provideService(GitLabCli.GitLabCli, cli),
      );
      yield* tracker.getViewer({ cwd: "/repo", host: "gitlab.example.com" });

      assert.deepStrictEqual(hosts, [scenario.host ?? "gitlab.example.com"]);
    }),
  );
});
