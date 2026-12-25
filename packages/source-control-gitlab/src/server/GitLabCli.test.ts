import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it, afterEach, expect, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpClient, HttpClientResponse, UrlParams, type HttpClientRequest } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import {
  DEFAULT_SERVER_SETTINGS,
  VcsProcessExitError,
  VcsProcessSpawnError,
} from "@t3tools/contracts";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabCredentials from "./GitLabCredentials.ts";
import * as GitLabHttpApi from "./GitLabHttpApi.ts";
import { userFacingSourceControlDetail } from "@t3tools/source-control-core/server/SourceControlProvider";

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

      const result = yield* Effect.gen(function* () {
        const glab = yield* GitLabCli.GitLabCli;
        return yield* glab.getMergeRequest({
          cwd: "/repo",
          reference: "42",
        });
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

  it.effect("fails with a typed error and skips glab when the description cannot be read", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bodyDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-gitlab-mr-body-" });
      const glab = yield* GitLabCli.GitLabCli;
      const error = yield* glab
        .createMergeRequest({
          cwd: "/repo",
          baseBranch: "main",
          headSelector: "feature/mr",
          title: "Add MR",
          bodyFile: path.join(bodyDir, "missing.md"),
        })
        .pipe(Effect.flip);

      assert.strictEqual(error._tag, "GitLabMergeRequestBodyReadError");
      assert.strictEqual(error.detail, "The merge request description could not be read.");
      expect(mockedRun).not.toHaveBeenCalled();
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

      const result = yield* Effect.gen(function* () {
        const glab = yield* GitLabCli.GitLabCli;
        return yield* glab.listMergeRequests({
          cwd: "/repo",
          headSelector: "feature/mr-list",
          state: "all",
        });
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

  it.effect(
    "retries oversized MR lists with smaller pages without losing same-named branches",
    () =>
      Effect.gen(function* () {
        const entries = Array.from({ length: 4 }, (_, index) => ({
          iid: index + 1,
          title: "MR " + index,
          // The first alone escapes past the default 1 MB cap; together they pass the list cap.
          description: index === 0 ? '"'.repeat(600_000) : "x".repeat(3_000_000),
          web_url: "https://gitlab.com/acme/web/-/merge_requests/" + (index + 1),
          target_branch: "main",
          source_branch: "feature",
          source_project_id: index === 3 ? 100 : 101,
          target_project_id: 100,
        }));
        mockedRun.mockImplementation((input) => {
          const size = Number(input.args[input.args.indexOf("--per-page") + 1]);
          const pageIndex = input.args.indexOf("--page");
          const page = pageIndex < 0 ? 1 : Number(input.args[pageIndex + 1]);
          const raw = JSON.stringify(entries.slice((page - 1) * size, page * size));
          const cap = input.maxOutputBytes ?? 1_000_000;
          return Effect.succeed({
            ...processOutput(raw.slice(0, cap)),
            stdoutTruncated: raw.length > cap,
          });
        });
        const glab = yield* GitLabCli.GitLabCli;
        const result = yield* glab.listMergeRequests({
          cwd: "/repo",
          headSelector: "feature",
          state: "open",
          limit: 4,
        });
        assert.deepStrictEqual(
          result.map((mr) => mr.number),
          [1, 2, 3, 4],
        );
        assert.strictEqual(result[3]?.isCrossRepository, false);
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

  it.effect("surfaces a friendly error when the merge request is not found", () =>
    Effect.gen(function* () {
      const cause = new VcsProcessExitError({
        operation: "GitLabCli.execute",
        command: "glab",
        cwd: "/repo",
        exitCode: 1,
        detail: "GET 404 merge request not found",
        failureKind: "not-found",
      });
      mockedRun.mockReturnValueOnce(Effect.fail(cause));

      const error = yield* Effect.gen(function* () {
        const glab = yield* GitLabCli.GitLabCli;
        return yield* glab.getMergeRequest({
          cwd: "/repo",
          reference: "4888",
        });
      }).pipe(Effect.flip);

      assert.equal(error.message.includes("Merge request 4888 was not found"), true);
      assert.strictEqual(error._tag, "GitLabMergeRequestNotFoundError");
      assert.strictEqual(error.command, "glab");
      assert.strictEqual(error.cwd, "/repo");
      assert.strictEqual(error.cause, cause);
      assert.equal(error.message.includes(cause.detail), false);
    }),
  );

  it.effect.each([
    { repository: "group/project", args: ["api", "projects/group%2Fproject"], env: {} },
    {
      repository: "https://gitlab.example.com:8443/group/sub/project.git",
      args: ["api", "--hostname", "gitlab.example.com:8443", "projects/group%2Fsub%2Fproject"],
      // The environment token is the default host's login, not this host's.
      env: { GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" },
    },
    {
      repository: "https://gitlab.com/group/project/-/tree/main",
      args: ["api", "--hostname", "gitlab.com", "projects/group%2Fproject"],
      env: {},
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
      remote: "git+ssh://git@gitlab.example.com/project.git",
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

  it.effect.each(["not-found", "command-failed"] as const)(
    "exposes fixed repository lookup details only for not-found (%s)",
    (failureKind) =>
      Effect.gen(function* () {
        const cause = new VcsProcessExitError({
          operation: "GitLabCli.execute",
          command: "glab",
          cwd: "/repo",
          exitCode: 1,
          detail: "GET 404 project not found",
          failureKind,
        });
        mockedRun.mockReturnValueOnce(Effect.fail(cause));

        const error = yield* Effect.gen(function* () {
          const glab = yield* GitLabCli.GitLabCli;
          return yield* glab.getRepositoryCloneUrls({
            cwd: "/repo",
            repository: "missing/\tproject",
          });
        }).pipe(Effect.flip);

        assert.strictEqual(error._tag, "GitLabCliCommandError");
        assert.strictEqual(error.cause, cause);
        assert.strictEqual(
          userFacingSourceControlDetail(error),
          failureKind === "not-found"
            ? "Repository missing/ project was not found. Check the owner and name and try again."
            : undefined,
        );
      }),
  );

  it.effect("preserves rate-limit failures as a distinct error", () =>
    Effect.gen(function* () {
      const cause = new VcsProcessExitError({
        operation: "GitLabCli.execute",
        command: "glab",
        cwd: "/repo",
        exitCode: 1,
        detail: "API rate limit exceeded.",
        failureKind: "rate-limited",
      });
      mockedRun.mockReturnValueOnce(Effect.fail(cause));

      const glab = yield* GitLabCli.GitLabCli;
      const error = yield* glab
        .execute({ cwd: "/repo", args: ["api", "projects"] })
        .pipe(Effect.flip);

      assert.strictEqual(error._tag, "GitLabCliRateLimitError");
      assert.strictEqual(error.cause, cause);
    }),
  );
});

describe("GitLabCli HTTP mode", () => {
  function makeHttpEnv(input: {
    readonly tokens?: Record<string, string>;
    readonly responder: (req: HttpClientRequest.HttpClientRequest) => Response;
    readonly processRun?: NonNullable<
      TestSourceControlHost.TestSourceControlHostOptions["process"]
    >["run"];
    readonly gitExecute?: NonNullable<
      TestSourceControlHost.TestSourceControlHostOptions["git"]
    >["execute"];
  }) {
    const hostLayer = TestSourceControlHost.layer({
      settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
        sourceControlHosts: {
          gitlab: { tokens: input.tokens ?? { "gitlab.com": "glpat-http-token" } },
        },
      }),
      process: {
        run:
          input.processRun ??
          ((cmd) => {
            if (cmd.command === "git" && cmd.args[0] === "remote") {
              return Effect.succeed(
                processOutput("origin\thttps://gitlab.com/team/web.git (fetch)\n"),
              );
            }
            return Effect.fail(
              new VcsProcessSpawnError({
                operation: cmd.operation,
                command: cmd.command,
                cwd: cmd.cwd,
                cause: new Error(`Unexpected command ${cmd.command}`),
              }),
            );
          }),
      },
      git: {
        resolvePrimaryRemoteName: () => Effect.succeed("origin"),
        ...(input.gitExecute ? { execute: input.gitExecute } : {}),
      },
    });
    const credsLayer = GitLabCredentials.layer.pipe(Layer.provide(hostLayer));
    const httpApiLayer = GitLabHttpApi.layer.pipe(
      Layer.provide(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((req) =>
            Effect.succeed(HttpClientResponse.fromWeb(req, input.responder(req))),
          ),
        ),
      ),
    );
    return GitLabCli.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(hostLayer, credsLayer, httpApiLayer, NodeServices.layer)),
    );
  }

  it.effect(
    "serves listMergeRequests, getMergeRequest, createRepository, and createMergeRequest over HTTP without glab",
    () =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; method: string; body: string }> = [];
        const layer = makeHttpEnv({
          responder: (req) => {
            const query = UrlParams.toString(req.urlParams);
            const url = query ? `${req.url}?${query}` : req.url;
            const body =
              req.body._tag === "Uint8Array" ? new TextDecoder().decode(req.body.body) : "";
            requests.push({ url, method: req.method, body });
            if (req.url.endsWith("/namespaces/team")) {
              return new Response(JSON.stringify({ id: 99 }), { status: 200 });
            }
            if (req.method === "POST" && req.url.endsWith("/projects")) {
              return new Response(
                JSON.stringify({
                  path_with_namespace: "team/new-repo",
                  web_url: "https://gitlab.com/team/new-repo",
                  http_url_to_repo: "https://gitlab.com/team/new-repo.git",
                  ssh_url_to_repo: "git@gitlab.com:team/new-repo.git",
                }),
                { status: 201 },
              );
            }
            if (req.url.endsWith("/merge_requests") && req.method === "GET") {
              return new Response(
                JSON.stringify([
                  {
                    iid: 15,
                    title: "HTTP listed MR",
                    web_url: "https://gitlab.com/team/web/-/merge_requests/15",
                    source_branch: "feat/http",
                    target_branch: "main",
                    state: "opened",
                  },
                ]),
                { status: 200 },
              );
            }
            if (req.url.endsWith("/merge_requests/42")) {
              return new Response(
                JSON.stringify({
                  iid: 42,
                  title: "HTTP viewed MR",
                  web_url: "https://gitlab.com/team/web/-/merge_requests/42",
                  source_branch: "feat/view",
                  target_branch: "main",
                  state: "opened",
                }),
                { status: 200 },
              );
            }
            return new Response(JSON.stringify({ iid: 43 }), { status: 201 });
          },
        });

        yield* Effect.gen(function* () {
          const glab = yield* GitLabCli.GitLabCli;
          const fileSystem = yield* FileSystem.FileSystem;
          const bodyFile = yield* fileSystem.makeTempFileScoped({ prefix: "t3-gitlab-http-mr-" });
          yield* fileSystem.writeFileString(bodyFile, "HTTP body");

          const listed = yield* glab.listMergeRequests({
            cwd: "/repo",
            headSelector: "feat/http",
            state: "open",
          });
          expect(listed).toHaveLength(1);
          expect(listed[0]?.number).toBe(15);

          const single = yield* glab.getMergeRequest({ cwd: "/repo", reference: "42" });
          expect(single.number).toBe(42);
          expect(single.title).toBe("HTTP viewed MR");

          const repo = yield* glab.createRepository({
            cwd: "/repo",
            repository: "team/new-repo",
            visibility: "private",
          });
          expect(repo.nameWithOwner).toBe("team/new-repo");

          yield* glab.createMergeRequest({
            cwd: "/repo",
            baseBranch: "main",
            headSelector: "feat/new",
            title: "New HTTP MR",
            bodyFile,
          });
        }).pipe(Effect.scoped, Effect.provide(layer));

        expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
          "GET https://gitlab.com/api/v4/projects/team%2Fweb/merge_requests?source_branch=feat%2Fhttp&per_page=20&page=1&state=opened",
          "GET https://gitlab.com/api/v4/projects/team%2Fweb/merge_requests/42",
          "GET https://gitlab.com/api/v4/namespaces/team",
          "POST https://gitlab.com/api/v4/projects",
          "POST https://gitlab.com/api/v4/projects/team%2Fweb/merge_requests",
        ]);
        expect(JSON.parse(requests[4]!.body)).toMatchObject({
          source_branch: "feat/new",
          target_branch: "main",
          title: "New HTTP MR",
          description: "HTTP body",
        });
      }),
  );

  it.effect("falls back to git fetch and checkout when glab binary is unavailable", () =>
    Effect.gen(function* () {
      const gitArgs: Array<ReadonlyArray<string>> = [];
      const layer = makeHttpEnv({
        responder: () => new Response("{}", { status: 200 }),
        processRun: (cmd) => {
          if (cmd.command === "git" && cmd.args[0] === "remote") {
            return Effect.succeed(
              processOutput("origin\thttps://gitlab.com/team/web.git (fetch)\n"),
            );
          }
          return Effect.fail(
            new VcsProcessSpawnError({
              operation: cmd.operation,
              command: "glab",
              cwd: cmd.cwd,
              cause: Object.assign(new Error("spawn glab ENOENT"), { code: "ENOENT" }),
            }),
          );
        },
        gitExecute: (cmd) =>
          Effect.sync(() => {
            gitArgs.push(cmd.args);
            return processOutput("");
          }),
      });

      yield* Effect.gen(function* () {
        const glab = yield* GitLabCli.GitLabCli;
        yield* glab.checkoutMergeRequest({ cwd: "/repo", reference: "42" });
      }).pipe(Effect.provide(layer));

      expect(gitArgs).toEqual([
        ["fetch", "origin", "refs/merge-requests/42/head"],
        ["checkout", "-B", "mr-42", "FETCH_HEAD"],
      ]);
    }),
  );
});
