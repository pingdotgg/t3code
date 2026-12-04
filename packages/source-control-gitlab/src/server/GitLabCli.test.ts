import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, afterEach, expect, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as GitLabCli from "./GitLabCli.ts";

const mockedRun = vi.fn<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>();
const noRemotes = {
  remotes: () =>
    Effect.succeed(
      Effect.succeed({
        remotes: [],
        freshness: {
          source: "live-local" as const,
          observedAt: DateTime.makeUnsafe(0),
          expiresAt: Option.none(),
        },
      }),
    ),
};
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

it.effect.each([
  { operation: "view", requestedHost: "gitlab.example.test:8443", mapped: true },
  { operation: "api", requestedHost: "gitlab.example.test:8443", mapped: true },
  {
    operation: "api",
    requestedHost: "gitlab.example.test:8443",
    mapped: true,
    configFailure: "first",
  },
  {
    operation: "api",
    requestedHost: "gitlab.example.test:8443",
    mapped: false,
    configFailure: "all",
  },
  {
    operation: "api",
    requestedHost: "gitlab.example.test:8443",
    mapped: false,
    configFailure: "recover",
  },
  {
    operation: "api",
    requestedHost: "gitlab.example.test:8443",
    mapped: false,
    configFailure: "recover",
    requestedApiHost: "gitlab.example.test:8443",
  },
  {
    operation: "api",
    requestedHost: "gitlab.example.test:8443",
    mapped: false,
    configFailure: "recover",
    requestedApiHost: "api.example.test:8443",
  },
  { operation: "api", requestedHost: "other.gitlab.example.test:8443", mapped: false },
  {
    operation: "api",
    requestedHost: "gitlab.example.test:8443",
    mapped: false,
    apiHost: "https://user:password@gitlab.example.test:8443",
  },
] as const)(
  "routes $operation for $requestedHost using the configured host (mapped: $mapped, failed query: $configFailure, requested API host: $requestedApiHost)",
  (scenario) =>
    Effect.gen(function* () {
      const { operation, requestedHost, mapped } = scenario;
      const recovering = "configFailure" in scenario && scenario.configFailure === "recover";
      const allQueriesFail = "configFailure" in scenario && scenario.configFailure === "all";
      let recovered = false;
      const calls: SourceControlHost.SourceControlProcessInput[] = [];
      const webHost = "gitlab.example.test:8443";
      const cliHost = "GitLab-SSH.example.test";
      const path = "/team/nested/repo/-/merge_requests/42";
      const glab = yield* GitLabCli.make.pipe(
        Effect.provide(
          TestSourceControlHost.layer({
            git: {
              remotes: () =>
                Effect.succeed(
                  Effect.succeed({
                    remotes: [
                      ...("configFailure" in scenario && scenario.configFailure === "first"
                        ? [
                            {
                              name: "upstream",
                              url: "git@unavailable.example.test:team/repo.git",
                              pushUrl: Option.none(),
                              isPrimary: true,
                            },
                          ]
                        : []),
                      {
                        name: "origin",
                        url: `git@${cliHost}:team/nested/repo.git`,
                        pushUrl: Option.none(),
                        isPrimary: true,
                      },
                    ],
                    freshness: {
                      source: "live-local",
                      observedAt: DateTime.makeUnsafe(0),
                      expiresAt: Option.none(),
                    },
                  }),
                ),
            },
            process: {
              run: (input) => {
                calls.push(input);
                if (input.args[0] === "config") {
                  assert.strictEqual(input.timeoutMs, 3_000);
                  const candidate = input.args[4];
                  if (
                    candidate === "unavailable.example.test" ||
                    allQueriesFail ||
                    (recovering && candidate === cliHost && !recovered)
                  ) {
                    return Effect.fail(
                      new VcsProcessExitError({
                        operation: input.operation,
                        command: input.command,
                        cwd: input.cwd,
                        exitCode: 1,
                        detail: "Host configuration is unavailable.",
                        failureKind: "command-failed",
                      }),
                    );
                  }
                  assert.ok(candidate === cliHost || candidate === requestedHost);
                  return Effect.succeed(
                    processOutput(
                      candidate === cliHost
                        ? `${"apiHost" in scenario ? scenario.apiHost : webHost}\n`
                        : "requestedApiHost" in scenario
                          ? `${scenario.requestedApiHost}\n`
                          : "",
                    ),
                  );
                }
                assert.strictEqual(
                  input.env?.GITLAB_HOST,
                  mapped || (recovering && recovered) ? cliHost : requestedHost,
                );
                if (recovering) recovered = true;
                if (operation !== "api") {
                  assert.strictEqual(input.args.at(-1), `https://${cliHost}${path}`);
                }
                return Effect.succeed(
                  processOutput(
                    JSON.stringify({
                      iid: 42,
                      title: "Split-host MR",
                      web_url: `https://${webHost}${path}`,
                      target_branch: "main",
                      source_branch: "feature/mr",
                    }),
                  ),
                );
              },
            },
          }).pipe(Layer.merge(FileSystem.layerNoop({}))),
        ),
      );
      const input = { cwd: "/repo", reference: `https://${webHost}${path}` };
      if (operation === "view") {
        const result = yield* glab.getMergeRequest(input);
        assert.strictEqual(result.number, 42);
        assert.strictEqual(result.url, input.reference);
      } else {
        yield* glab.execute({ cwd: "/repo", host: requestedHost, args: ["api", "user"] });
        yield* glab.execute({ cwd: "/repo", host: requestedHost, args: ["api", "user"] });
        if (recovering)
          yield* glab.execute({ cwd: "/repo", host: requestedHost, args: ["api", "user"] });
      }
      assert.strictEqual(
        calls.filter((input) => input.args[0] !== "config").length,
        operation === "api" ? (recovering ? 3 : 2) : 1,
      );
      assert.strictEqual(
        calls.filter((input) => input.args[0] === "config").length,
        (recovering ? 3 : allQueriesFail ? 4 : mapped ? 1 : 2) +
          ("configFailure" in scenario && scenario.configFailure === "first" ? 1 : 0),
      );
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
        reference: "42",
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
      yield* glab.createMergeRequest({
        cwd: "/repo",
        baseBranch: "main",
        headSelector: "feature/mr",
        title: "Add MR",
        bodyFile,
      });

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
      args: ["api", "--hostname", "gitlab.example.com:8443", "projects/group%2Fsub%2Fproject"],
      // The environment token is the default host's login, not this host's.
      env: { GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" },
    },
  ])("looks up $repository by its project path", ({ repository, args, env }) =>
    Effect.gen(function* () {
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
});
