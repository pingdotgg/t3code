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

const mockedRun = vi.fn<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>();
const layer = it.layer(
  GitLabCli.layer.pipe(
    Layer.provide(TestSourceControlHost.layer({ process: { run: mockedRun } })),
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

afterEach(() => {
  mockedRun.mockReset();
});

/**
 * A GitLab at `code.example.com` with `projects` by their API names and the merge requests each
 * has, and the glab settings for it. Returns the service and every glab call made, as its
 * arguments or its GraphQL project.
 */
const gitLabBelowPath = (
  settings: Record<string, string>,
  projects: Record<string, ReadonlyArray<number>>,
) => {
  const calls: Array<string> = [];
  return GitLabCli.make.pipe(
    Effect.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            const [command, target = "", key = ""] = input.args;
            if (command === "config") {
              calls.push(`config ${key}`);
              return Effect.succeed(processOutput(`${settings[key] ?? ""}\n`));
            }
            if (target === "graphql") {
              const { fullPath } = JSON.parse(input.stdin ?? "").variables;
              calls.push(`graphql ${fullPath}`);
              return Effect.succeed(
                processOutput(
                  JSON.stringify({
                    data: {
                      currentUser: { username: "me" },
                      project: fullPath in projects ? { id: fullPath } : null,
                    },
                  }),
                ),
              );
            }
            calls.push(input.args.join(" "));
            const repo = input.args.indexOf("--repo") + 1;
            const [, encoded = "", , number] = target.split(/[/?]/u);
            const name =
              repo > 0
                ? input.args[repo]!.replace("code.example.com/", "")
                : decodeURIComponent(encoded);
            const mergeRequest = Number(repo > 0 ? key : number);
            const mergeRequests = projects[name];
            if (
              mergeRequests &&
              (Number.isNaN(mergeRequest) || mergeRequests.includes(mergeRequest))
            ) {
              return Effect.succeed(processOutput(JSON.stringify({ path_with_namespace: name })));
            }
            // As glab prints them: `glab mr` does not say which of the two is missing.
            const detail =
              repo > 0
                ? `Failed to get merge request ${mergeRequest}: 404 Not Found.`
                : `glab: 404 ${mergeRequests ? "Not found" : "Project Not Found"} (HTTP 404)`;
            input.classifyFailure?.(detail);
            return Effect.fail(
              new VcsProcessExitError({
                operation: "GitLabCli.execute",
                command: "glab",
                cwd: input.cwd,
                exitCode: 1,
                detail,
                failureKind: "not-found",
              }),
            );
          },
        },
      }),
    ),
    Effect.map((glab) => ({ glab, calls })),
  );
};
const HOST = { cwd: "/repo", host: "code.example.com" };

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
        mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("{}")));

        const glab = yield* GitLabCli.GitLabCli;
        yield* glab.execute({ cwd: "/repo", host, args: ["api", "user"] });

        expect(mockedRun).toHaveBeenCalledWith(
          expect.objectContaining({ env: { GITLAB_HOST: host, ...withheld } }),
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
      withheld: { GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" },
    },
  ])(
    "keeps the environment token from the host glab picks for $reference in a $remote checkout",
    ({ remote, reference, withheld }) =>
      Effect.gen(function* () {
        const environments: Array<unknown> = [];
        const glab = yield* GitLabCli.make.pipe(
          Effect.provide(
            TestSourceControlHost.layer({
              process: {
                run: (input) => {
                  if (input.command === "git")
                    return Effect.succeed(processOutput(`origin\t${remote} (fetch)\n`));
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
    { setting: "subfolder", settings: { subfolder: "/gitlab/" } },
    { setting: "api_host", settings: { api_host: "code.example.com/gitlab" } },
  ])("reads a project GitLab does not have as a web name below glab's $setting", ({ settings }) =>
    Effect.gen(function* () {
      const { glab, calls } = yield* gitLabBelowPath(settings, { "team/app": [7] });
      const read = glab.execute({
        ...HOST,
        args: ["api", "projects/gitlab%2Fteam%2Fapp/merge_requests/7?per_page=1"],
      });

      assert.include((yield* read).stdout, "team/app");
      yield* read;

      // The second read names the project as the first one found it, with no settings read.
      assert.deepStrictEqual(calls, [
        "api projects/gitlab%2Fteam%2Fapp/merge_requests/7?per_page=1",
        "config subfolder",
        "config api_host",
        "api projects/team%2Fapp/merge_requests/7?per_page=1",
        "api projects/team%2Fapp/merge_requests/7?per_page=1",
      ]);
    }),
  );

  it.effect("reads a GraphQL project that came back null as a web name", () =>
    Effect.gen(function* () {
      const { glab, calls } = yield* gitLabBelowPath({ subfolder: "gitlab" }, { "team/app": [7] });
      const stdin = JSON.stringify({ query: "{}", variables: { fullPath: "gitlab/team/app" } });

      const answer = yield* glab.execute({ ...HOST, args: ["api", "graphql"], stdin });

      assert.include(answer.stdout, '"id":"team/app"');
      assert.deepStrictEqual(calls, [
        "graphql gitlab/team/app",
        "config subfolder",
        "config api_host",
        "graphql team/app",
      ]);
    }),
  );

  it.effect("asks GitLab for the project before `glab mr` acts on a web name", () =>
    Effect.gen(function* () {
      const { glab, calls } = yield* gitLabBelowPath({ subfolder: "gitlab" }, { "team/app": [7] });

      yield* glab.execute({ ...HOST, args: ["mr", "close", "7", "--repo", "gitlab/team/app"] });

      assert.deepStrictEqual(calls, [
        "mr close 7 --repo gitlab/team/app",
        "config subfolder",
        "config api_host",
        "api projects/gitlab%2Fteam%2Fapp?license=false",
        "mr close 7 --repo code.example.com/team/app",
      ]);
    }),
  );

  // An SSH remote names `gitlab/team/app` as the API does; `team/app` is another project.
  it.effect("keeps a project GitLab has when something inside it is missing", () =>
    Effect.gen(function* () {
      const { glab, calls } = yield* gitLabBelowPath(
        { subfolder: "gitlab" },
        { "gitlab/team/app": [7], "team/app": [7, 8] },
      );
      const read = (number: number) =>
        glab.execute({
          ...HOST,
          args: ["api", `projects/gitlab%2Fteam%2Fapp/merge_requests/${number}`],
        });

      assert.include((yield* read(7)).stdout, "gitlab/team/app");
      assert.strictEqual((yield* Effect.result(read(8)))._tag, "Failure");
      assert.include((yield* read(7)).stdout, "gitlab/team/app");
      const closed = yield* Effect.result(
        glab.execute({ ...HOST, args: ["mr", "close", "8", "--repo", "gitlab/team/app"] }),
      );

      assert.strictEqual(closed._tag, "Failure");
      assert.deepStrictEqual(calls, [
        "api projects/gitlab%2Fteam%2Fapp/merge_requests/7",
        "api projects/gitlab%2Fteam%2Fapp/merge_requests/8",
        "api projects/gitlab%2Fteam%2Fapp/merge_requests/7",
        "mr close 8 --repo gitlab/team/app",
        "config subfolder",
        "config api_host",
        "api projects/gitlab%2Fteam%2Fapp?license=false",
      ]);
    }),
  );

  // The SSH key reads the private `gitlab/team/app`; the glab account does not see it.
  it.effect(
    "never reads an SSH remote's name as a web name, even for a project it cannot see",
    () =>
      Effect.gen(function* () {
        const { glab, calls } = yield* gitLabBelowPath(
          { subfolder: "gitlab" },
          { "team/app": [7] },
        );
        yield* glab.keepProjectName(HOST.host, "gitlab/team/app");

        const read = yield* Effect.result(
          glab.execute({ ...HOST, args: ["api", "projects/gitlab%2Fteam%2Fapp/merge_requests/7"] }),
        );
        const closed = yield* Effect.result(
          glab.execute({ ...HOST, args: ["mr", "close", "7", "--repo", "gitlab/team/app"] }),
        );

        assert.strictEqual(read._tag, "Failure");
        assert.strictEqual(closed._tag, "Failure");
        assert.deepStrictEqual(calls, [
          "api projects/gitlab%2Fteam%2Fapp/merge_requests/7",
          "mr close 7 --repo gitlab/team/app",
        ]);
      }),
  );

  it.effect.each([
    { case: "the server has no path", settings: {}, name: "group/team/app" },
    { case: "the name is not below the path", settings: { subfolder: "gitlab" }, name: "a/b/c" },
    { case: "only a project would be left", settings: { subfolder: "gitlab" }, name: "gitlab/a" },
    {
      case: "the path is another server's",
      settings: { api_host: "api.example.com/gitlab" },
      name: "gitlab/team/app",
    },
  ])("reports a missing project once when $case", ({ settings, name }) =>
    Effect.gen(function* () {
      const { glab, calls } = yield* gitLabBelowPath(settings, {
        a: [],
        "b/c": [],
        "team/app": [],
      });

      const result = yield* Effect.result(
        glab.execute({ ...HOST, args: ["api", `projects/${encodeURIComponent(name)}`] }),
      );

      assert.strictEqual(result._tag, "Failure");
      assert.lengthOf(
        calls.filter((call) => call.startsWith("api")),
        1,
      );
    }),
  );
});
