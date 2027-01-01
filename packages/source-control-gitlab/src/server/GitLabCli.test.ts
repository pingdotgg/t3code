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
      args: ["api", "--hostname", "gitlab.example.com:8443", "projects/group%2Fsub%2Fproject"],
      // The environment token is the default host's login, not this host's.
      env: { GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" },
    },
  ])("looks up $repository by its project path", ({ repository, args, env }) =>
    Effect.gen(function* () {
      mockedRun.mockImplementation((input) =>
        Effect.succeed(
          processOutput(
            input.args[0] === "config"
              ? ""
              : JSON.stringify({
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
});

it.effect.each([
  // As glab writes it on its first run.
  { settings: "api_host: gitlab.com\n    # Such as 'gitlab'\n    subfolder:\n", asks: false },
  { settings: "subfolder: gitlab\n", asks: true },
  { settings: "api_host: https://code.example.com:8443/gitlab\n", asks: true },
])("starts glab for a server's path only where its settings can have one: $asks", (row) =>
  Effect.gen(function* () {
    let calls = 0;
    const glab = yield* GitLabCli.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          TestSourceControlHost.layer({
            process: {
              run: () => {
                calls++;
                return Effect.succeed(processOutput(""));
              },
            },
          }),
          FileSystem.layerNoop({ readFileString: () => Effect.succeed(row.settings) }),
          Layer.succeed(HostProcess.Environment, {}),
        ),
      ),
    );
    assert.strictEqual(yield* glab.serverPath({ host: "code.example.com" }), "");
    assert.strictEqual(calls > 0, row.asks);
  }),
);

// regression: #20226
it.effect.each([
  { setting: "subfolder", value: "/gitlab/", name: "gitlab/team/app", project: "team/app" },
  {
    setting: "api_host",
    value: "https://code.example.com:8443/gitlab",
    name: "gitlab/team/app",
    project: "team/app",
  },
  // A group can be called like the path.
  {
    setting: "subfolder",
    value: "gitlab",
    name: "gitlab/gitlab/team/app",
    project: "gitlab/team/app",
  },
  // Another server's path says nothing about this one, where this is a nested group.
  {
    setting: "api_host",
    value: "api.example.com/gitlab",
    name: "gitlab/team/app",
    project: "gitlab/team/app",
  },
])("reads $name with $setting $value as $project, also right after an outage", (row) =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    let isReachable = false;
    const glab = yield* GitLabCli.make.pipe(
      Effect.provide(
        Layer.merge(
          TestSourceControlHost.layer({
            process: {
              run: (input) => {
                if (input.args[0] === "config") {
                  calls.push("config");
                  return Effect.succeed(
                    processOutput(input.args[2] === row.setting ? `${row.value}\n` : ""),
                  );
                }
                calls.push(input.args.join(" "));
                return isReachable
                  ? Effect.succeed(processOutput("{}"))
                  : Effect.fail(
                      new VcsProcessExitError({
                        operation: input.operation,
                        command: input.command,
                        cwd: input.cwd,
                        exitCode: 1,
                        detail: "GitLab is unreachable.",
                      }),
                    );
              },
            },
          }),
          FileSystem.layerNoop({}),
        ),
      ),
    );
    const request = glab.execute({
      cwd: "/repo",
      host: "code.example.com",
      args: ["api", `projects/${encodeURIComponent(row.name)}/issues?page=1`],
    });
    yield* Effect.flip(request);
    isReachable = true;
    yield* request;
    const sent = `api projects/${encodeURIComponent(row.project)}/issues?page=1`;
    assert.deepStrictEqual(
      calls.filter((call) => call !== "config"),
      [sent, sent],
    );
    // glab's settings are read once, not for every request.
    assert.lengthOf(calls, 4);
  }),
);

// regression: #20226. `glab config set subfolder gitlab` saves the path for its checkout only.
it.effect("reads a path from the settings of the checkout a request runs in", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-gitlab-settings-" });
    const at = (...parts: ReadonlyArray<string>) => path.join(root, ...parts);
    const worktreeGit = at("mounted", ".git", "worktrees", "linked");
    for (const directory of [
      at("home", ".config", "glab-cli"),
      at("mounted", ".git", "glab-cli"),
      at("mounted", "packages"),
      path.join(worktreeGit, "glab-cli"),
      at("linked"),
      at("plain", ".git"),
    ]) {
      yield* fileSystem.makeDirectory(directory, { recursive: true });
    }
    const settings = "subfolder: gitlab\n";
    yield* fileSystem.writeFileString(at("home", ".config", "glab-cli", "config.yml"), "hosts:\n");
    yield* fileSystem.writeFileString(at("mounted", ".git", "glab-cli", "config.yml"), settings);
    yield* fileSystem.writeFileString(path.join(worktreeGit, "glab-cli", "config.yml"), settings);
    yield* fileSystem.writeFileString(at("linked", ".git"), `gitdir: ${worktreeGit}\n`);

    const calls: Array<string> = [];
    const glab = yield* GitLabCli.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          TestSourceControlHost.layer({
            process: {
              run: ({ args, cwd }) => {
                calls.push(`${path.relative(root, cwd)}: ${args.slice(0, 3).join(" ")}`);
                return Effect.succeed(
                  processOutput(args[2] === "subfolder" && cwd !== at("home") ? "gitlab\n" : ""),
                );
              },
            },
          }),
          Layer.succeed(HostProcess.Environment, {}),
          Layer.succeed(HostProcess.HomeDirectory, at("home")),
        ),
      ),
    );
    const read = (cwd: string) =>
      glab.execute({
        cwd,
        host: "code.example.com",
        args: ["api", "projects/gitlab%2Fteam%2Fapp/issues/7"],
      });
    const asked = (cwd: string) => [
      `${cwd}: config get subfolder`,
      `${cwd}: config get api_host`,
      `${cwd}: api projects/team%2Fapp/issues/7`,
    ];
    yield* read(at("plain"));
    yield* read(at("mounted", "packages"));
    yield* read(at("linked"));
    assert.deepStrictEqual(calls, [
      // A checkout without settings of its own starts no glab to find that out.
      "plain: api projects/gitlab%2Fteam%2Fapp/issues/7",
      ...asked(path.join("mounted", "packages")),
      ...asked("linked"),
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
