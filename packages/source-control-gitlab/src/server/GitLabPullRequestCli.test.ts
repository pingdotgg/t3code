import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { afterEach, assert, describe, expect, it, vi } from "@effect/vitest";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { definition } from "../shared/definition.ts";
import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabPullRequestCli from "./GitLabPullRequestCli.ts";

const mockedExecute = vi.fn<GitLabCli.GitLabCli["Service"]["execute"]>();

const layer = it.layer(
  GitLabPullRequestCli.layer.pipe(
    Layer.provide(
      Layer.mock(GitLabCli.GitLabCli)({
        execute: mockedExecute,
      }),
    ),
    Layer.provide(NodeCrypto.layerDigest),
  ),
);

function output(stdout: string, stdoutTruncated = false, stdoutInvalidUtf8 = false) {
  return {
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout,
    stderr: "",
    stdoutTruncated,
    stderrTruncated: false,
    stdoutInvalidUtf8,
  };
}

function mergeRequests(count: number, firstNumber: number): string {
  return JSON.stringify(
    Array.from({ length: count }, (_, index) => ({
      iid: firstNumber + index,
      title: `Merge request ${firstNumber + index}`,
      web_url: `https://gitlab.com/acme/web/-/merge_requests/${firstNumber + index}`,
      source_branch: "feat/page",
      target_branch: "main",
      created_at: "2026-07-01T00:00:00Z",
      updated_at: "2026-07-02T00:00:00Z",
    })),
  );
}

function diffPage(firstIndex: number, count = 100): string {
  return JSON.stringify(
    Array.from({ length: count }, (_, index) => ({
      old_path: `src/${firstIndex + index}.ts`,
      new_path: `src/${firstIndex + index}.ts`,
      diff: "@@ -1 +1 @@\n-a\n+b\n",
    })),
  );
}

function notes(count: number, firstId: number): string {
  return JSON.stringify(
    Array.from({ length: count }, (_, index) => ({
      id: firstId + index,
      body: `note ${firstId + index}`,
      author: { username: "bilal" },
      created_at: "2026-07-01T00:00:00Z",
    })),
  );
}

const author = { id: 1, username: "bilal" };
const labelPermission = output(
  JSON.stringify({
    data: { project: { mergeRequest: { userPermissions: { adminMergeRequest: false } } } },
  }),
);
const reviewer = { id: 5, username: "octocat" };

function mergeRequestJson(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    iid: 7,
    title: "Merge request 7",
    web_url: "https://gitlab.com/acme/web/-/merge_requests/7",
    source_branch: "feat/page",
    target_branch: "main",
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-07-02T00:00:00Z",
    author,
    ...overrides,
  });
}

function sourceBranchJson(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    data: {
      project: {
        mergeRequest: {
          state: "merged",
          sourceBranch: "feat/page",
          diffHeadSha: "head",
          sourceProject: { fullPath: "acme/web" },
          userPermissions: { removeSourceBranch: true },
          ...overrides,
        },
      },
    },
  });
}

function argsOfCall(index: number): ReadonlyArray<string> {
  return callAt(index).args;
}

function callAt(index: number) {
  const call = mockedExecute.mock.calls[index];
  assert.isDefined(call);
  return call[0];
}

function graphqlListPage(
  numbers: ReadonlyArray<number>,
  pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null },
): string {
  return JSON.stringify({
    data: {
      metadata: { enterprise: true },
      project: {
        mergeRequests: {
          pageInfo,
          nodes: numbers.map((number) => ({
            iid: String(number),
            title: `Merge request ${number}`,
            webUrl: `https://gitlab.com/acme/web/-/merge_requests/${number}`,
            createdAt: "2026-07-01T00:00:00Z",
            updatedAt: "2026-07-02T00:00:00Z",
            sourceBranch: "feat/page",
            targetBranch: "main",
            approved: true,
            approvedBy: { nodes: [{ username: "julius" }] },
          })),
        },
      },
    },
  });
}

function graphqlRequestOf(index: number) {
  return JSON.parse(callAt(index).stdin ?? "{}") as {
    readonly query: string;
    readonly variables: Record<string, unknown>;
  };
}

afterEach(() => {
  mockedExecute.mockReset();
});

layer("GitLabPullRequestCli.layer", (it) => {
  it.effect("keeps reading approvers after the last page of notes", () =>
    Effect.gen(function* () {
      const first = Array.from({ length: 100 }, (_, i) => ({ username: `user${i}` }));
      mockedExecute.mockImplementation(({ stdin }) => {
        const { variables } = JSON.parse(stdin ?? "{}");
        const more = variables.approverCursor === null;
        const mergeRequest = {
          diffHeadSha: "head",
          approvedBy: {
            nodes: more ? first : [{ username: "last" }],
            pageInfo: { hasNextPage: more, endCursor: more ? "more" : null },
          },
          ...(more ? { notes: { nodes: [], pageInfo: { hasNextPage: false } } } : {}),
        };
        return Effect.succeed(output(JSON.stringify({ data: { project: { mergeRequest } } })));
      });
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
      const result = yield* cli.listReactions({ cwd: "/w", repository: "acme/web", number: 7 });
      expect(result.approvers.size).toBe(101);
      expect(result.approvers.has("last")).toBe(true);
      expect(result.approvalHeadSha).toBe("head");
    }),
  );

  it.effect("batches approval reads at GitLab's page limit and skips an empty list", () =>
    Effect.gen(function* () {
      mockedExecute.mockImplementation(({ stdin }) => {
        const { variables } = JSON.parse(stdin ?? "{}");
        return Effect.succeed(
          output(
            JSON.stringify({
              data: {
                metadata: { enterprise: true },
                project: {
                  mergeRequests: {
                    nodes: variables.iids.map((iid: string) => ({
                      iid,
                      approved: true,
                      approvedBy: { nodes: [{ username: "reviewer" }] },
                    })),
                  },
                },
              },
            }),
          ),
        );
      });
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
      const reference = { cwd: "/w", repository: "acme/web", host: "gitlab.internal" };
      expect(yield* cli.getListStates({ ...reference, numbers: [] })).toEqual(new Map());
      expect(mockedExecute).not.toHaveBeenCalled();
      const decisions = yield* cli.getListStates({
        ...reference,
        numbers: Array.from({ length: 101 }, (_, index) => index + 1),
      });
      expect(callAt(0).host).toBe(reference.host);
      expect(callAt(1).host).toBe(reference.host);
      expect(decisions.size).toBe(101);
      expect(decisions.get(101)).toEqual({ reviewDecision: "approved", checksState: null });
      expect(mockedExecute).toHaveBeenCalledTimes(2);
      expect(
        [0, 1].map((index) => JSON.parse(callAt(index).stdin ?? "{}").variables.iids.length),
      ).toEqual([100, 1]);
      expect(argsOfCall(0)).toEqual([
        "api",
        "graphql",
        "--method",
        "POST",
        "--input",
        "-",
        "--header",
        "Content-Type: application/json",
      ]);
    }),
  );

  it.effect("asks GitLab for one row more than the page, to probe for a next page", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(Effect.succeed(output(mergeRequests(3, 1))));
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const batch = yield* cli.listMergeRequests({
        cwd: "/w",
        repository: "acme/web",
        state: "open",
        involvement: "all",
        viewer: "bilal",
        limit: 10,
      });

      assert.strictEqual(batch.items.length, 3);
      assert.isFalse(batch.truncated);
      assert.strictEqual(batch.cursorAdvance, 3);
      const path = argsOfCall(0)[1] ?? "";
      expect(path).toContain("projects/acme%2Fweb/merge_requests");
      expect(path).toContain("per_page=11");
      expect(path).toContain("state=opened");
    }),
  );

  it.effect(
    "lists through GraphQL with the filters GitLab narrows there, declaring only those",
    () =>
      Effect.gen(function* () {
        mockedExecute.mockReturnValue(
          Effect.succeed(output(graphqlListPage([1], { hasNextPage: false, endCursor: null }))),
        );
        const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

        yield* cli.listMergeRequests({
          cwd: "/w",
          repository: "acme/web",
          state: "open",
          involvement: "all",
          viewer: "bilal",
          limit: 10,
          query: " page ",
          graphql: true,
          cursor: {
            updatedBefore: "2026-07-03T00:00:00Z",
            delivered: 10,
            resumeAfter: "eyJpZCI6IjEifQ",
          },
          filters: {
            labels: [["bug"], ["size:S", "size:XS"]],
            excludedLabels: ["wontfix"],
            author: "octocat",
            draft: "hide",
            review: "changes-requested",
          },
        });

        const { query, variables } = graphqlRequestOf(0);
        expect(variables).toEqual({
          fullPath: "acme/web",
          first: 10,
          after: "eyJpZCI6IjEifQ",
          state: "opened",
          authorUsername: "octocat",
          search: "page",
          labels: ["bug"],
          draft: false,
          reviewStates: ["REQUESTED_CHANGES"],
          notLabels: ["wontfix"],
        });
        expect(query).toContain("reviewStates: $reviewStates");
        expect(query).toContain("not: { labels: $notLabels }");
        expect(query).not.toContain("$approvedBy");

        // Beside a reviewer, GitLab would match only that reviewer's own state.
        yield* cli.listMergeRequests({
          cwd: "/w",
          repository: "acme/web",
          state: "open",
          involvement: "reviewing",
          viewer: "bilal",
          limit: 10,
          graphql: true,
          filters: { review: "changes-requested" },
        });
        expect(graphqlRequestOf(1).variables).toMatchObject({ reviewerUsername: "bilal" });
        expect(graphqlRequestOf(1).variables).not.toHaveProperty("reviewStates");
      }),
  );

  it.effect("walks GraphQL pages by GitLab's cursor and hands the last one back", () =>
    Effect.gen(function* () {
      mockedExecute
        .mockReturnValueOnce(
          Effect.succeed(output(graphqlListPage([1, 2], { hasNextPage: true, endCursor: "c1" }))),
        )
        .mockReturnValueOnce(
          Effect.succeed(output(graphqlListPage([3], { hasNextPage: true, endCursor: "c2" }))),
        );
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const batch = yield* cli.listMergeRequests({
        cwd: "/w",
        repository: "acme/web",
        state: "open",
        involvement: "all",
        viewer: "bilal",
        limit: 3,
        graphql: true,
        filters: { review: "approved" },
      });

      expect(batch).toMatchObject({ truncated: true, cursorAdvance: 3, resumeAfter: "c2" });
      expect(batch.items.map((item) => item.number)).toEqual([1, 2, 3]);
      expect(batch.listStates?.get(3)).toEqual({ reviewDecision: "approved", checksState: null });
      expect([0, 1].map((call) => graphqlRequestOf(call).variables)).toMatchObject([
        { first: 3, after: null, approvedBy: ["Any"] },
        { first: 1, after: "c1" },
      ]);
    }),
  );

  it.effect("reads REST for a REST cursor, and when a first GraphQL read or command fails", () =>
    Effect.gen(function* () {
      mockedExecute
        .mockReturnValueOnce(Effect.succeed(output(mergeRequests(1, 1))))
        .mockReturnValueOnce(
          Effect.succeed(
            output(JSON.stringify({ errors: [{ message: "Field 'search' doesn't exist" }] })),
          ),
        )
        .mockReturnValueOnce(Effect.succeed(output(mergeRequests(1, 1))))
        .mockReturnValueOnce(Effect.succeed(output(JSON.stringify({ errors: [] }))))
        .mockReturnValueOnce(
          Effect.fail(
            new GitLabCli.GitLabCliCommandError({
              operation: "execute",
              command: "glab",
              cwd: "/w",
              cause: new Error("502 Bad Gateway"),
            }),
          ),
        )
        .mockReturnValueOnce(Effect.succeed(output(mergeRequests(1, 2))));
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
      const list = (cursor?: { updatedBefore: string; delivered: number; resumeAfter?: string }) =>
        cli.listMergeRequests({
          cwd: "/w",
          repository: "acme/web",
          state: "open",
          involvement: "all",
          viewer: "bilal",
          limit: 10,
          // A cursor, not the host's current answer, picks the API.
          graphql: cursor?.resumeAfter === undefined,
          ...(cursor === undefined ? {} : { cursor }),
        });

      yield* list({ updatedBefore: "2026-07-03T00:00:00Z", delivered: 10 });
      const fellBack = yield* list();
      // A resumed GraphQL read stays on GraphQL and fails, since REST would read `delivered` as an offset.
      const resumed = yield* Effect.result(
        list({ updatedBefore: "2026-07-03T00:00:00Z", delivered: 10, resumeAfter: "c1" }),
      );
      const commandFailed = yield* list();

      expect(fellBack.items.map((item) => item.number)).toEqual([1]);
      expect(fellBack).not.toHaveProperty("resumeAfter");
      expect(mockedExecute.mock.calls.map(([request]) => request.args[1]?.split("?")[0])).toEqual([
        "projects/acme%2Fweb/merge_requests",
        "graphql",
        "projects/acme%2Fweb/merge_requests",
        "graphql",
        "graphql",
        "projects/acme%2Fweb/merge_requests",
      ]);
      expect(commandFailed.items.map((item) => item.number)).toEqual([2]);
      expect(resumed).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "GitLabMergeRequestReadError" },
      });
    }),
  );

  it.effect("advances beyond several pages sharing the cursor timestamp", () =>
    Effect.gen(function* () {
      mockedExecute
        .mockReturnValueOnce(Effect.succeed(output(mergeRequests(11, 144))))
        .mockReturnValueOnce(Effect.succeed(output(mergeRequests(11, 155))));
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const batch = yield* cli.listMergeRequests({
        cwd: "/w",
        repository: "acme/web",
        state: "open",
        involvement: "all",
        viewer: "bilal",
        limit: 10,
        cursor: { updatedBefore: "2026-07-02T00:00:00Z", delivered: 150 },
      });

      expect(argsOfCall(0)[1]).toContain("per_page=11");
      expect(argsOfCall(0)[1]).toContain("page=14");
      expect(argsOfCall(1)[1]).toContain("page=15");
      expect(batch.items.map((item) => item.number)).toEqual([
        151, 152, 153, 154, 155, 156, 157, 158, 159, 160,
      ]);
      assert.isTrue(batch.truncated);
    }),
  );

  it.effect("URL-encodes a search, so it cannot add a parameter of its own", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(Effect.succeed(output("[]")));
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      yield* cli.listMergeRequests({
        cwd: "/w",
        repository: "acme/web",
        state: "open",
        involvement: "all",
        viewer: "bilal",
        limit: 10,
        query: '-a&per_page=1 "b"',
      });

      const path = argsOfCall(0)[1] ?? "";
      expect(path).toContain("search=-a%26per_page%3D1%20%22b%22");
      assert.strictEqual(path.match(/per_page=/g)?.length, 1);
    }),
  );

  it.effect("reads a page of merge requests larger than the VCS default output limit", () =>
    Effect.gen(function* () {
      const vcsDefaultMaxOutputBytes = 1_000_000;
      const rows = (JSON.parse(mergeRequests(100, 1)) as ReadonlyArray<object>).map((row) => ({
        ...row,
        description: "x".repeat(20_000),
      }));
      const response = JSON.stringify(rows);
      expect(Buffer.byteLength(response)).toBeGreaterThan(vcsDefaultMaxOutputBytes);
      mockedExecute.mockImplementationOnce(({ maxOutputBytes = vcsDefaultMaxOutputBytes }) =>
        Effect.succeed(
          maxOutputBytes >= Buffer.byteLength(response)
            ? output(response)
            : output(response.slice(0, maxOutputBytes), true),
        ),
      );
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const batch = yield* cli.listMergeRequests({
        cwd: "/w",
        repository: "acme/web",
        state: "open",
        involvement: "all",
        viewer: "bilal",
        limit: 99,
      });

      assert.strictEqual(batch.items.length, 99);
      assert.isTrue(batch.truncated);
    }),
  );

  it.effect.each([
    { action: "merge", autoMerge: "false", mergeMethod: "squash" },
    { action: "enable-auto-merge", autoMerge: "true", mergeMethod: "squash" },
    { action: "merge", autoMerge: "false", mergeMethod: "rebase" },
  ] as const)(
    "$action with $mergeMethod succeeds on a project requiring the current source SHA",
    ({ action, autoMerge, mergeMethod }) =>
      Effect.gen(function* () {
        const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

        for (const headSha of ["first-head", "updated-head"]) {
          let currentHeadSha = headSha;
          mockedExecute.mockImplementation(({ cwd, args }) => {
            if (args[0] === "mr" && args[1] === "rebase") {
              return Effect.sync(() => {
                currentHeadSha = `${headSha}-rebased`;
                return output("");
              });
            }
            if (args[0] === "api") {
              return Effect.succeed(
                output(
                  mergeRequestJson({
                    diff_refs: { base_sha: "base", head_sha: currentHeadSha, start_sha: "start" },
                  }),
                ),
              );
            }
            if (args.includes("--rebase") || args[args.indexOf("--sha") + 1] !== currentHeadSha) {
              return Effect.fail(
                new GitLabCli.GitLabCliCommandError({
                  operation: "execute",
                  command: "glab",
                  cwd,
                  cause: new Error(
                    args.includes("--rebase")
                      ? "Merge must not combine --rebase with --sha: rebase changes the source HEAD"
                      : "SHA must match the current source branch HEAD",
                  ),
                }),
              );
            }
            return Effect.succeed(output(""));
          });

          yield* cli.runMergeRequestAction({
            cwd: "/w",
            repository: "acme/web",
            number: 7,
            action,
            mergeMethod,
          });

          const callsPerAction = mergeMethod === "rebase" ? 3 : 2;
          expect(
            mockedExecute.mock.calls.slice(-callsPerAction).map(([input]) => input.args),
          ).toEqual([
            ...(mergeMethod === "rebase" ? [["mr", "rebase", "7", "--repo", "acme/web"]] : []),
            ["api", "projects/acme%2Fweb/merge_requests/7"],
            [
              "mr",
              "merge",
              "7",
              "--repo",
              "acme/web",
              `--auto-merge=${autoMerge}`,
              "--yes",
              ...(mergeMethod === "squash" ? ["--squash"] : []),
              "--sha",
              mergeMethod === "rebase" ? `${headSha}-rebased` : headSha,
            ],
          ]);
        }
        expect(mockedExecute).toHaveBeenCalledTimes(mergeMethod === "rebase" ? 6 : 4);
      }),
  );

  it.effect("merges pinned to the head the caller reviewed, not the one it reads", () =>
    Effect.gen(function* () {
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
      mockedExecute.mockImplementation(({ args }) =>
        Effect.succeed(
          output(
            args[0] === "api"
              ? mergeRequestJson({
                  diff_refs: { base_sha: "base", head_sha: "pushed-head", start_sha: "start" },
                })
              : "",
          ),
        ),
      );
      yield* cli.runMergeRequestAction({
        cwd: "/w",
        repository: "acme/web",
        number: 7,
        action: "merge",
        mergeMethod: "squash",
        expectedHeadSha: "reviewed-head",
      });
      const merge = mockedExecute.mock.calls.at(-1)?.[0].args ?? [];
      expect(merge[merge.indexOf("--sha") + 1]).toBe("reviewed-head");

      // A rebase cannot be pinned, so a head that moved refuses it before rebasing.
      mockedExecute.mockClear();
      const refused = yield* Effect.flip(
        cli.runMergeRequestAction({
          cwd: "/w",
          repository: "acme/web",
          number: 7,
          action: "merge",
          mergeMethod: "rebase",
          expectedHeadSha: "reviewed-head",
        }),
      );
      expect(refused._tag).toBe("GitLabMutationRefusedError");
      expect(mockedExecute.mock.calls.map(([call]) => call.args[1])).not.toContain("rebase");
    }),
  );

  it.effect.each([
    {
      mergeMethod: "squash",
      squashOnMerge: false,
      squash: "Add thing\n\nCo-authored-by: Codex <noreply@openai.com>",
      flags: [
        "--squash",
        "--sha",
        "head",
        "--message",
        "Merge branch 'feature' into 'main'\n\nAdd thing\n\nCo-authored-by: Ada <ada@example.com>",
        "--squash-message",
        "Add thing",
      ],
    },
    {
      mergeMethod: "merge",
      squashOnMerge: false,
      squash: "Add thing\n\nCo-authored-by: Codex <noreply@openai.com>",
      flags: [
        "--sha",
        "head",
        "--message",
        "Merge branch 'feature' into 'main'\n\nAdd thing\n\nCo-authored-by: Ada <ada@example.com>",
      ],
    },
  ] as const)(
    "removes agent credits from GitLab's default messages for a $mergeMethod (squash on merge: $squashOnMerge)",
    ({ mergeMethod, squashOnMerge, squash, flags }) =>
      Effect.gen(function* () {
        const credits =
          "Co-authored-by: Ada <ada@example.com>\nCo-authored-by: Claude <noreply@anthropic.com>";
        mockedExecute.mockImplementation(({ args }) =>
          Effect.succeed(
            output(
              args[1] === "graphql"
                ? JSON.stringify({
                    data: {
                      project: {
                        mergeRequest: {
                          title: "Add thing",
                          squashOnMerge,
                          defaultMergeCommitMessage: `Merge branch 'feature' into 'main'\n\nAdd thing\n\n${credits}`,
                          defaultSquashCommitMessage: squash,
                        },
                      },
                    },
                  })
                : args[0] === "api"
                  ? mergeRequestJson({
                      diff_refs: { base_sha: "base", head_sha: "head", start_sha: "start" },
                    })
                  : "",
            ),
          ),
        );
        const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

        yield* cli.runMergeRequestAction({
          cwd: "/w",
          repository: "acme/web",
          number: 7,
          action: "merge",
          mergeMethod,
          removeAgentCreditsOnMerge: true,
        });

        expect(mockedExecute.mock.calls.at(-1)?.[0].args).toEqual([
          "mr",
          "merge",
          "7",
          "--repo",
          "acme/web",
          "--auto-merge=false",
          "--yes",
          ...flags,
        ]);
      }),
  );

  it.effect("reverts a merged merge request onto a new branch and opens a merge request", () =>
    Effect.gen(function* () {
      const mergeCommit = "dac72fa101758a44b0068a23666559920a74478f";
      mockedExecute
        .mockReturnValueOnce(
          Effect.succeed(
            output(
              mergeRequestJson({
                state: "merged",
                merge_commit_sha: mergeCommit,
                squash_commit_sha: "cb2d9f660ebe946e5056ae98993db5ea72b9bad1",
              }),
            ),
          ),
        )
        .mockReturnValue(Effect.succeed(output("{}")));
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      yield* cli.runMergeRequestAction({
        cwd: "/w",
        repository: "acme/web",
        number: 7,
        action: "revert",
      });

      expect(
        mockedExecute.mock.calls.map(([input]) => [
          input.args[1],
          input.stdin && JSON.parse(input.stdin),
        ]),
      ).toEqual([
        ["projects/acme%2Fweb/merge_requests/7", undefined],
        ["projects/acme%2Fweb/repository/branches", { branch: "revert-dac72fa1", ref: "main" }],
        [
          `projects/acme%2Fweb/repository/commits/${mergeCommit}/revert`,
          { branch: "revert-dac72fa1" },
        ],
        [
          "projects/acme%2Fweb/merge_requests",
          {
            source_branch: "revert-dac72fa1",
            target_branch: "main",
            title: 'Revert "Merge request 7"',
            description: "This reverts merge request !7",
            remove_source_branch: true,
          },
        ],
      ]);
    }),
  );

  it.effect.each([
    ["the revert conflicts", "/revert", "Failure"],
    ["opening the merge request fails", "/merge_requests", "Failure"],
    ["the request is interrupted", "/revert", "Interrupt"],
  ] as const)("deletes the revert branch when %s", ([, failingPath, outcome]) =>
    Effect.gen(function* () {
      mockedExecute.mockImplementation(({ args, cwd }) =>
        args[1]?.endsWith(failingPath) && args.includes("POST")
          ? outcome === "Interrupt"
            ? Effect.interrupt
            : Effect.fail(
                new GitLabCli.GitLabCliCommandError({
                  operation: "execute",
                  command: "glab",
                  cwd,
                  cause: new Error("GitLab rejected the write"),
                }),
              )
          : Effect.succeed(
              output(
                mergeRequestJson({
                  state: "merged",
                  merge_commit_sha: null,
                  squash_commit_sha: "abc12345ff",
                }),
              ),
            ),
      );
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const exit = yield* Effect.exit(
        cli.runMergeRequestAction({
          cwd: "/w",
          repository: "acme/web",
          number: 7,
          action: "revert",
        }),
      );

      expect(exit._tag).toBe("Failure");
      expect(mockedExecute.mock.calls.at(-1)?.[0].args.slice(1, 4)).toEqual([
        "projects/acme%2Fweb/repository/branches/revert-abc12345",
        "--method",
        "DELETE",
      ]);
    }),
  );

  it.effect("sends a comment body over stdin, never in argv", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(Effect.succeed(output("")));
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      yield* cli.commentOnMergeRequest({
        cwd: "/w",
        repository: "acme/web",
        number: 7,
        body: "true",
      });

      const call = mockedExecute.mock.calls[0];
      assert.isDefined(call);
      expect(call[0].args).toEqual([
        "api",
        "projects/acme%2Fweb/merge_requests/7/notes",
        "--method",
        "POST",
        "--input",
        "-",
        "--header",
        "Content-Type: application/json",
      ]);
      expect(call[0].stdin).toBe('{"body":"true"}');
    }),
  );

  it.effect("counts a file GitLab withheld as too large and offers to read it alone", () =>
    Effect.gen(function* () {
      mockedExecute
        .mockReturnValueOnce(
          Effect.succeed(
            output(
              JSON.stringify([
                { old_path: "src/a.ts", new_path: "src/a.ts", diff: "@@ -1 +1 @@\n-a\n+b\n" },
                { old_path: "src/huge.txt", new_path: "src/huge.txt", diff: "", too_large: true },
              ]),
            ),
          ),
        )
        .mockReturnValueOnce(
          Effect.succeed(
            output(
              JSON.stringify({
                data: {
                  project: {
                    mergeRequest: {
                      diffStatsSummary: { fileCount: 2 },
                      diffStats: [
                        { path: "src/a.ts", additions: 1, deletions: 1 },
                        { path: "src/huge.txt", additions: 20000, deletions: 0 },
                      ],
                    },
                  },
                },
              }),
            ),
          ),
        );
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const diff = yield* cli.getMergeRequestDiff({ cwd: "/w", repository: "acme/web", number: 7 });

      expect(diff.omittedFileStats).toEqual([
        { path: "src/huge.txt", additions: 20000, deletions: 0 },
      ]);
      assert.isTrue(diff.withheldFilesReadable);
    }),
  );

  it.effect("reads one withheld file's section from the merge request's raw diff", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(
          output(
            [
              "diff --git a/src/a.ts b/src/a.ts",
              "--- a/src/a.ts",
              "+++ b/src/a.ts",
              "@@ -1 +1 @@",
              "-a",
              "+b",
              "diff --git a/src/huge.txt b/src/huge.txt",
              "new file mode 100644",
              "--- /dev/null",
              "+++ b/src/huge.txt",
              "@@ -0,0 +1,2 @@",
              "+one",
              "+two",
              "",
            ].join("\n"),
          ),
        ),
      );
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const diff = yield* cli.getMergeRequestDiff({
        cwd: "/w",
        repository: "acme/web",
        number: 7,
        path: "src/huge.txt",
      });

      expect(argsOfCall(0)[1]).toBe("projects/acme%2Fweb/merge_requests/7/raw_diffs");
      assert.strictEqual(
        diff.patch,
        "diff --git a/src/huge.txt b/src/huge.txt\nnew file mode 100644\n--- /dev/null\n+++ b/src/huge.txt\n@@ -0,0 +1,2 @@\n+one\n+two\n",
      );
    }),
  );

  it.effect(
    "pages a merge request diff 30 files at a time, which GitLab 15.7 to 17.10 accept",
    () =>
      Effect.gen(function* () {
        mockedExecute
          .mockReturnValueOnce(Effect.succeed(output(diffPage(0, 30))))
          .mockReturnValueOnce(Effect.succeed(output(diffPage(30, 30))))
          .mockReturnValueOnce(Effect.succeed(output(diffPage(60, 5))));
        const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
        const target = { cwd: "/w", repository: "acme/web", number: 7 };

        let patch = "";
        let cursor: string | undefined;
        do {
          const slice = yield* cli.getMergeRequestDiff({ ...target, cursor });
          patch += slice.patch;
          cursor = slice.nextCursor ?? undefined;
        } while (cursor !== undefined);

        expect(mockedExecute.mock.calls.map(([call]) => call.args[1])).toEqual([
          "projects/acme%2Fweb/merge_requests/7/diffs?per_page=30&page=1",
          "projects/acme%2Fweb/merge_requests/7/diffs?per_page=30&page=2",
          "projects/acme%2Fweb/merge_requests/7/diffs?per_page=30&page=3",
        ]);
        assert.strictEqual(patch.match(/^diff --git /gm)?.length, 65);
        expect(patch).toContain("diff --git a/src/64.ts b/src/64.ts");
      }),
  );

  it.effect("reads a named commit from its own diff, and pages inside it", () =>
    Effect.gen(function* () {
      mockedExecute
        .mockReturnValueOnce(Effect.succeed(output(diffPage(0))))
        .mockReturnValueOnce(Effect.succeed(output(diffPage(100, 3))));
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
      const target = {
        cwd: "/w",
        repository: "acme/web",
        number: 7,
        commit: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0",
      };

      const first = yield* cli.getMergeRequestDiff(target);
      assert.isNotNull(first.nextCursor);
      const second = yield* cli.getMergeRequestDiff({ ...target, cursor: first.nextCursor });

      const commitPath =
        "projects/acme%2Fweb/repository/commits/a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0/diff";
      expect(argsOfCall(0)[1]).toBe(`${commitPath}?per_page=100&page=1`);
      expect(argsOfCall(1)[1]).toBe(`${commitPath}?per_page=100&page=2`);
      assert.isNull(second.nextCursor);
    }),
  );

  it.effect("refuses a commit that is not a sha rather than reading it into a path", () =>
    Effect.gen(function* () {
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const error = yield* Effect.flip(
        cli.getMergeRequestDiff({
          cwd: "/w",
          repository: "acme/web",
          number: 7,
          commit: "../../merge_requests/8/diffs",
        }),
      );

      assert.strictEqual(error._tag, "GitLabDiffCommitError");
      assert.strictEqual(mockedExecute.mock.calls.length, 0);
    }),
  );

  it.effect("reports undecodable diff file contents as binary", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(
          output(
            JSON.stringify({
              diff_refs: {
                base_sha: "a1b2c3d",
                head_sha: "b1c2d3e",
                start_sha: "a1b2c3d",
              },
            }),
          ),
        ),
      );
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(output("binary\uFFFDcontents", false, true)),
      );
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const error = yield* Effect.flip(
        cli.getMergeRequestDiffFileContents({
          cwd: "/w",
          repository: "acme/web",
          number: 7,
          changeType: "deleted",
          oldPath: "assets/logo.png",
          newPath: "assets/logo.png",
        }),
      );

      assert.strictEqual(error._tag, "GitLabDiffFileContentsUnavailableError");
      if (error._tag === "GitLabDiffFileContentsUnavailableError") {
        assert.strictEqual(error.path, "assets/logo.png");
        assert.strictEqual(error.reason, "binary");
      }
    }),
  );

  it.effect("returns valid text containing a literal replacement character", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(
          output(
            JSON.stringify({
              diff_refs: {
                base_sha: "a1b2c3d",
                head_sha: "b1c2d3e",
                start_sha: "a1b2c3d",
              },
            }),
          ),
        ),
      );
      mockedExecute.mockReturnValueOnce(Effect.succeed(output("before\uFFFDafter")));
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const contents = yield* cli.getMergeRequestDiffFileContents({
        cwd: "/w",
        repository: "acme/web",
        number: 7,
        changeType: "deleted",
        oldPath: "docs/encoding.md",
        newPath: "docs/encoding.md",
      });

      assert.strictEqual(contents.oldContents, "before\uFFFDafter");
    }),
  );

  it.effect("ends the diff on a page with no files rather than asking for it again", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(Effect.succeed(output("[]")));
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const diff = yield* cli.getMergeRequestDiff({
        cwd: "/w",
        repository: "acme/web",
        number: 7,
        cursor: "4",
      });

      assert.strictEqual(diff.patch, "");
      assert.isNull(diff.nextCursor);
    }),
  );

  it.effect("reads the project's merge settings as its merge capabilities", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(output(JSON.stringify({ merge_method: "ff", squash_option: "never" }))),
      );
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const capabilities = yield* cli.getProjectMergeCapabilities({
        cwd: "/w",
        repository: "acme/web",
      });

      assert.deepStrictEqual(capabilities, { merge: false, squash: false, rebase: true });
    }),
  );

  it.effect("walks the notes until GitLab answers with a short page", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(Effect.succeed(output(notes(100, 1))));
      mockedExecute.mockReturnValueOnce(Effect.succeed(output(notes(2, 101))));
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const { comments, truncated } = yield* cli.listNotes({
        cwd: "/w",
        repository: "acme/web",
        number: 7,
      });

      expect(argsOfCall(0).join(" ")).toContain("page=1");
      expect(argsOfCall(1).join(" ")).toContain("page=2");
      assert.strictEqual(comments.length, 102);
      assert.isFalse(truncated);
    }),
  );

  it.effect(
    "reads a positioned discussion at its line and an overview discussion as a thread and a finding",
    () =>
      Effect.gen(function* () {
        mockedExecute.mockReturnValueOnce(
          Effect.succeed(
            output(
              JSON.stringify([
                {
                  id: "abc123",
                  notes: [
                    {
                      id: 1,
                      body: "rename this",
                      author: { username: "bilal", avatar_url: "https://avatars/b.png" },
                      created_at: "2026-07-01T00:00:00Z",
                      resolvable: true,
                      resolved: true,
                      position: {
                        position_type: "text",
                        new_path: "src/a.ts",
                        old_path: "src/a.ts",
                        new_line: 12,
                        old_line: null,
                        base_sha: "base",
                        start_sha: "start",
                        head_sha: "head",
                      },
                    },
                    {
                      id: 2,
                      body: "done",
                      author: { username: "julius" },
                      created_at: "2026-07-01T01:00:00Z",
                    },
                  ],
                },
                { id: "def456", notes: [{ id: 3, body: "ship it", created_at: "2026-07-01Z" }] },
                {
                  id: "ghi789",
                  notes: [
                    {
                      id: 4,
                      body: "mention the new flag in the README",
                      created_at: "2026-07-01T02:00:00Z",
                      resolvable: true,
                      resolved: false,
                    },
                    {
                      id: 5,
                      body: "will do",
                      created_at: "2026-07-01T03:00:00Z",
                      resolvable: true,
                      resolved: false,
                    },
                  ],
                },
                {
                  id: "jkl012",
                  notes: [
                    {
                      id: 6,
                      body: "already addressed",
                      created_at: "2026-07-01T04:00:00Z",
                      resolvable: true,
                      resolved: true,
                    },
                  ],
                },
                {
                  id: "file789",
                  notes: [
                    {
                      id: 7,
                      body: "split this file",
                      created_at: "2026-07-01Z",
                      position: {
                        position_type: "file",
                        new_path: "src/b.ts",
                        old_path: "src/b.ts",
                        new_line: null,
                        old_line: null,
                      },
                    },
                  ],
                },
                {
                  id: "img012",
                  notes: [
                    {
                      id: 8,
                      body: "logo is blurry",
                      created_at: "2026-07-01Z",
                      position: {
                        position_type: "image",
                        new_path: "logo.png",
                        old_path: "logo.png",
                        new_line: null,
                        old_line: null,
                      },
                    },
                  ],
                },
              ]),
            ),
          ),
        );
        const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

        const { threads, diffRefsByThreadId, overviewFindingIds } = yield* cli.listDiscussions({
          cwd: "/w",
          repository: "acme/web",
          number: 7,
        });

        expect(overviewFindingIds).toEqual(["4"]);
        expect(threads.map(({ id, path, line, side }) => ({ id, path, line, side }))).toEqual([
          { id: "abc123", path: "src/a.ts", line: 12, side: "right" },
          { id: "ghi789", path: null, line: null, side: "right" },
          { id: "jkl012", path: null, line: null, side: "right" },
          { id: "file789", path: "src/b.ts", line: null, side: "right" },
          { id: "img012", path: "logo.png", line: null, side: "right" },
        ]);
        expect(threads[1]).toMatchObject({ isResolved: false });
        expect(threads[1]?.comments.map(({ id }) => id)).toEqual(["4", "5"]);
        expect(threads[2]).toMatchObject({ isResolved: true });
        expect([...diffRefsByThreadId]).toEqual([
          ["abc123", { baseSha: "base", startSha: "start", headSha: "head" }],
        ]);
        expect(threads[0]).toMatchObject({ isResolved: true });
        assert.strictEqual(threads[0]?.comments.length, 2);
      }),
  );

  it.effect("sends a review as its comments, then its summary, then the verdict", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(
          output(
            JSON.stringify({
              iid: 7,
              title: "t",
              web_url: "https://gitlab.com/acme/web/-/merge_requests/7",
              source_branch: "feat",
              target_branch: "main",
              created_at: "2026-07-01T00:00:00Z",
              updated_at: "2026-07-01T00:00:00Z",
              diff_refs: { base_sha: "base", head_sha: "head", start_sha: "start" },
            }),
          ),
        ),
      );
      // Line 12 is added after a removed line, so GitLab's old counter there is 11, not 0.
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(
          output(
            JSON.stringify([
              {
                old_path: "src/a.ts",
                new_path: "src/b.ts",
                renamed_file: true,
                diff: "@@ -8,4 +9,4 @@\n a\n b\n-c\n+d\n+e\n f\n-g\n",
              },
            ]),
          ),
        ),
      );
      mockedExecute.mockReturnValue(Effect.succeed(output("{}")));
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      yield* cli.submitReview({
        cwd: "/w",
        repository: "acme/web",
        number: 7,
        verdict: "approve",
        body: "Looks right.",
        comments: [
          {
            path: "src/b.ts",
            oldPath: "src/a.ts",
            position: { kind: "deleted", oldLine: 4 },
            body: "why remove?",
          },
          {
            path: "src/b.ts",
            oldPath: "src/a.ts",
            startPosition: { kind: "context", oldLine: 9, newLine: 10, side: "right" },
            position: { kind: "added", newLine: 12 },
            body: "this block",
          },
          {
            path: "src/b.ts",
            startPosition: { kind: "added", newLine: 12 },
            position: { kind: "added", newLine: 12 },
            body: "one line",
          },
        ],
      });

      expect(argsOfCall(0)[1]).toContain("merge_requests/7");
      expect(argsOfCall(1)[1]).toContain("merge_requests/7/diffs");
      expect(argsOfCall(2)[1]).toContain("/discussions");
      expect(JSON.parse(callAt(2).stdin ?? "")).toEqual({
        body: "why remove?",
        position: {
          base_sha: "base",
          head_sha: "head",
          start_sha: "start",
          position_type: "text",
          old_path: "src/a.ts",
          new_path: "src/b.ts",
          old_line: 4,
        },
      });
      // sha1("src/b.ts")
      const fileHash = "e55a8d6c5dd26e72538fd71fb7695dd829c8dab5";
      expect(JSON.parse(callAt(3).stdin ?? "").position).toMatchObject({
        new_line: 12,
        line_range: {
          start: { line_code: `${fileHash}_9_10`, type: null, old_line: 9, new_line: 10 },
          end: { line_code: `${fileHash}_11_12`, type: "new", new_line: 12 },
        },
      });
      expect(JSON.parse(callAt(4).stdin ?? "").position).not.toHaveProperty("line_range");
      expect(argsOfCall(5)[1]).toContain("/notes");
      expect(argsOfCall(6)[1]).toContain("/approve");
    }),
  );

  it.effect("approves at the head the caller reviewed", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValue(Effect.succeed(output("{}")));
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
      const approval = {
        cwd: "/w",
        repository: "acme/web",
        number: 7,
        verdict: "approve" as const,
        body: "",
        comments: [],
      };

      yield* cli.submitReview({ ...approval, expectedHeadSha: "0a1b2c3d4e5f" });
      expect(argsOfCall(0)[1]).toContain("merge_requests/7/approve");
      expect(JSON.parse(callAt(0).stdin ?? "{}")).toEqual({ sha: "0a1b2c3d4e5f" });

      yield* cli.submitReview(approval);
      expect(argsOfCall(1)[1]).toContain("merge_requests/7/approve");
      expect(callAt(1).stdin).toBeUndefined();
    }),
  );

  it.effect("posts no line comment when the head is no longer the one the caller reviewed", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(
          output(
            JSON.stringify({
              iid: 7,
              title: "t",
              web_url: "https://gitlab.com/acme/web/-/merge_requests/7",
              source_branch: "feat",
              target_branch: "main",
              created_at: "2026-07-01T00:00:00Z",
              updated_at: "2026-07-01T00:00:00Z",
              diff_refs: { base_sha: "base", head_sha: "newer-head", start_sha: "start" },
            }),
          ),
        ),
      );
      mockedExecute.mockReturnValue(Effect.succeed(output("{}")));
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const refused = yield* Effect.flip(
        cli.submitReview({
          cwd: "/w",
          repository: "acme/web",
          number: 7,
          verdict: "approve",
          body: "Looks right.",
          expectedHeadSha: "reviewed-head",
          comments: [{ path: "src/b.ts", position: { kind: "added", newLine: 12 }, body: "nit" }],
        }),
      );

      expect(refused.message).toContain("the head is now newer-head, not reviewed-head");
      expect(mockedExecute).toHaveBeenCalledTimes(1);
      expect(argsOfCall(0)[1]).toContain("merge_requests/7");
    }),
  );

  it.effect("requests changes as a reviewer and reports what GitLab refused", () =>
    Effect.gen(function* () {
      mockedExecute
        .mockReturnValueOnce(Effect.succeed(output(JSON.stringify({ username: "bilal" }))))
        .mockReturnValueOnce(
          Effect.succeed(
            output(JSON.stringify({ data: { mergeRequestSetReviewers: { errors: [] } } })),
          ),
        )
        .mockReturnValueOnce(
          Effect.succeed(
            output(
              JSON.stringify({
                data: { mergeRequestRequestChanges: { errors: ["Merge request is locked"] } },
              }),
            ),
          ),
        );
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const error = yield* Effect.flip(
        cli.submitReview({
          cwd: "/w",
          repository: "acme/web",
          number: 7,
          verdict: "request-changes",
          body: "Needs work",
          comments: [{ path: "src/a.ts", position: { kind: "added", newLine: 4 }, body: "nit" }],
        }),
      );

      expect(mockedExecute).toHaveBeenCalledTimes(3);
      const target = { projectPath: "acme/web", iid: "7" };
      const setReviewers = JSON.parse(callAt(1).stdin ?? "");
      expect(setReviewers.query).toContain("operationMode: APPEND");
      expect(setReviewers.variables).toEqual({ ...target, reviewers: ["bilal"] });
      const requestChanges = JSON.parse(callAt(2).stdin ?? "");
      expect(requestChanges.query).toContain("mergeRequestRequestChanges");
      expect(requestChanges.variables).toEqual(target);
      assert.strictEqual(error._tag, "GitLabMutationRefusedError");
      expect(error.detail).toBe("GitLab refused it: Merge request is locked");
    }),
  );

  it.effect("removes the reader's own award from a later page, and stops at an empty page", () =>
    Effect.gen(function* () {
      const others = Array.from({ length: 100 }, (_, index) =>
        index === 0 ? null : { id: index, name: "thumbsup", user: { username: "julius" } },
      );
      const page = (awards: ReadonlyArray<unknown>) =>
        Effect.succeed(output(JSON.stringify(awards)));
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(output(JSON.stringify({ username: "bilal" }))),
      );
      mockedExecute.mockReturnValueOnce(page(others));
      mockedExecute.mockReturnValueOnce(
        page([{ id: 500, name: "thumbsup", user: { username: "bilal" } }]),
      );
      mockedExecute.mockReturnValueOnce(Effect.succeed(output("{}")));
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(output(JSON.stringify({ username: "bilal" }))),
      );
      mockedExecute.mockReturnValueOnce(page(others));
      mockedExecute.mockReturnValueOnce(page([]));
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
      const remove = {
        cwd: "/w",
        repository: "acme/web",
        number: 7,
        content: "thumbs-up",
        reacted: false,
      } as const;

      yield* cli.setReaction(remove);
      yield* cli.setReaction(remove);

      const awards = "projects/acme%2Fweb/merge_requests/7/award_emoji";
      expect(mockedExecute.mock.calls.map((_, index) => argsOfCall(index)[1])).toEqual([
        "user",
        `${awards}?per_page=100&page=1`,
        `${awards}?per_page=100&page=2`,
        `${awards}/500`,
        "user",
        `${awards}?per_page=100&page=1`,
        `${awards}?per_page=100&page=2`,
      ]);
      expect(argsOfCall(3)).toContain("DELETE");
    }),
  );

  it.effect("shows a failed child pipeline that left the head pipeline green", () =>
    Effect.gen(function* () {
      mockedExecute.mockImplementation((request) => {
        switch (request.args[1]) {
          case "graphql":
            return Effect.succeed(output("{}"));
          case "projects/12/pipelines/31/bridges?per_page=100":
            return Effect.succeed(
              output(
                JSON.stringify([
                  {
                    name: "deploy",
                    status: "success",
                    downstream_pipeline: {
                      status: "failed",
                      web_url: "https://gitlab.com/bilal/web/-/pipelines/32",
                    },
                  },
                  { name: "docs", status: "created", downstream_pipeline: null },
                ]),
              ),
            );
          default:
            return Effect.succeed(
              output(
                mergeRequestJson({
                  // A fork's pipeline runs in the source project, so its id is not the target's.
                  head_pipeline: {
                    id: 31,
                    project_id: 12,
                    status: "success",
                    web_url: "https://gitlab.com/bilal/web/-/pipelines/31",
                  },
                }),
              ),
            );
        }
      });
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const detail = yield* cli.getMergeRequestDetail({
        cwd: "/w",
        repository: "acme/web",
        host: "gitlab.com",
        number: 7,
      });

      expect(detail.checks.map((check) => [check.name, check.status, check.url])).toEqual([
        ["Pipeline", "success", "https://gitlab.com/bilal/web/-/pipelines/31"],
        ["deploy", "failure", "https://gitlab.com/bilal/web/-/pipelines/32"],
      ]);
      expect(
        mockedExecute.mock.calls.find(([request]) => request.args[1]?.includes("/bridges"))?.[0]
          .host,
      ).toBe("gitlab.com");
    }),
  );

  it.effect.each([
    {
      answer: JSON.stringify({
        data: { project: { mergeRequest: { userPermissions: { adminMergeRequest: true } } } },
      }),
      expected: true,
    },
  ])(
    "reads merge and label permissions without reading the trigger jobs or fork settings",
    ({ answer, expected }) =>
      Effect.gen(function* () {
        mockedExecute.mockImplementation(({ args }) =>
          Effect.succeed(
            output(
              args[1] === "graphql"
                ? answer
                : mergeRequestJson({
                    head_pipeline: { id: 31, project_id: 12, status: "success" },
                    user: { can_merge: false },
                    source_project_id: 12,
                    target_project_id: 12,
                    allow_collaboration: null,
                  }),
            ),
          ),
        );
        const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

        const detail = yield* cli.getMergeRequestDetail({
          cwd: "/w",
          repository: "acme/web",
          number: 7,
          downstreamChecks: false,
        });

        expect(detail.viewerCanMerge).toBe(false);
        expect(detail.maintainerCanModify).toBeUndefined();
        expect(detail.viewerCanEditLabels).toBe(expected);
        expect(mockedExecute).toHaveBeenCalledTimes(2);
      }),
  );

  it.effect(
    "offers the project's and its groups' labels, marking those already applied, and keeps an applied label past the page",
    () =>
      Effect.gen(function* () {
        mockedExecute.mockImplementation(({ args }) =>
          Effect.succeed(
            output(
              args[1]?.includes("/labels?")
                ? JSON.stringify([
                    { name: "bug", color: "#d9534f", description: "Something is broken" },
                    { name: "docs", color: null, description: null },
                    { name: "legacy", color: null, description: null, archived: true },
                    { name: "wontfix", color: null, description: null, archived: true },
                  ])
                : mergeRequestJson({ labels: ["bug", "wontfix", "stale"] }),
            ),
          ),
        );
        const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

        const list = yield* cli.listLabelCandidates({
          cwd: "/w",
          repository: "acme/web",
          number: 7,
        });

        expect(
          mockedExecute.mock.calls
            .map(([call]) => call.args[1])
            .find((path) => path?.includes("/labels?")),
        ).toBe("projects/acme%2Fweb/labels?per_page=100&include_ancestor_groups=true");
        expect(list).toEqual({
          candidates: [
            { name: "stale", color: null, description: null, isApplied: true },
            { name: "bug", color: "#d9534f", description: "Something is broken", isApplied: true },
            { name: "docs", color: null, description: null, isApplied: false },
            { name: "wontfix", color: null, description: null, isApplied: true },
          ],
          truncated: false,
        });
      }),
  );

  it.effect("adds labels the project has in one write", () =>
    Effect.gen(function* () {
      mockedExecute.mockImplementation(({ args }) =>
        Effect.succeed(
          output(
            args.includes("PUT")
              ? "{}"
              : JSON.stringify({
                  name: decodeURIComponent(args[1]?.split("/labels/")[1]?.split("?")[0] ?? ""),
                  color: null,
                }),
          ),
        ),
      );
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      yield* cli.setLabels({
        cwd: "/w",
        repository: "acme/web",
        number: 7,
        labels: ["bug", "docs"],
        applied: true,
      });

      const write = mockedExecute.mock.calls.find(([call]) => call.args.includes("PUT"))?.[0];
      assert.isDefined(write);
      expect(write.args[1]).toBe("projects/acme%2Fweb/merge_requests/7");
      expect(JSON.parse(write.stdin ?? "")).toEqual({ add_labels: "bug,docs" });
      expect(argsOfCall(0)[1]).toBe("projects/acme%2Fweb/labels/bug?include_ancestor_groups=true");
    }),
  );

  it.effect("refuses to add a label the project lacks, since GitLab would create it", () =>
    Effect.gen(function* () {
      mockedExecute.mockImplementation(() =>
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
              detail: "404 Label Not Found",
              failureKind: "not-found",
            }),
          }),
        ),
      );
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const result = yield* cli
        .setLabels({ cwd: "/w", repository: "acme/web", number: 7, labels: ["bug"], applied: true })
        .pipe(Effect.flip);

      expect(result).toMatchObject({ _tag: "GitLabUnknownLabelError", labels: ["bug"] });
      expect(argsOfCall(0)[1]).toBe("projects/acme%2Fweb/labels/bug?include_ancestor_groups=true");
      expect(mockedExecute.mock.calls.some(([call]) => call.args.includes("PUT"))).toBe(false);
    }),
  );

  it.effect("removes labels without looking them up", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(Effect.succeed(output("{}")));
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      yield* cli.setLabels({
        cwd: "/w",
        repository: "acme/web",
        number: 7,
        labels: ["bug"],
        applied: false,
      });

      expect(mockedExecute).toHaveBeenCalledTimes(1);
      expect(JSON.parse(callAt(0).stdin ?? "")).toEqual({ remove_labels: "bug" });
    }),
  );

  it.effect.each([{ answer: sourceBranchJson({}), expected: true }])(
    "asks GitLab whether a merged merge request's branch can be deleted",
    ({ answer, expected }) =>
      Effect.gen(function* () {
        mockedExecute
          .mockReturnValueOnce(Effect.succeed(output(mergeRequestJson({ state: "merged" }))))
          .mockReturnValueOnce(Effect.succeed(labelPermission))
          .mockReturnValueOnce(Effect.succeed(output(answer)));
        const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

        const detail = yield* cli.getMergeRequestDetail({
          cwd: "/w",
          repository: "acme/web",
          number: 7,
        });

        expect(detail.viewerCanDeleteBranch).toBe(expected);
        expect(argsOfCall(2)).toContain("graphql");
      }),
  );

  it.effect("deletes the source branch in the source project once its head is the merged one", () =>
    Effect.gen(function* () {
      mockedExecute
        .mockReturnValueOnce(
          Effect.succeed(output(sourceBranchJson({ sourceProject: { fullPath: "fork/web" } }))),
        )
        .mockReturnValueOnce(
          Effect.succeed(
            output(
              JSON.stringify({
                default: false,
                commit: { id: "head", authored_date: "2026-11-03T20:29:40.000-07:00" },
              }),
            ),
          ),
        )
        .mockReturnValueOnce(Effect.succeed(output("")));
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      yield* cli.runMergeRequestAction({
        cwd: "/w",
        repository: "acme/web",
        number: 7,
        action: "delete-branch",
      });

      expect(argsOfCall(1)).toEqual(["api", "projects/fork%2Fweb/repository/branches/feat%2Fpage"]);
      expect(argsOfCall(2)).toEqual([
        "api",
        "projects/fork%2Fweb/repository/branches/feat%2Fpage",
        "--method",
        "DELETE",
        "--header",
        "If-Unmodified-Since: Wed, 04 Nov 2026 03:29:40 GMT",
      ]);
    }),
  );

  it.effect.each([
    { reason: "open", source: { state: "opened" }, branch: undefined },
    { reason: "default-branch", source: {}, branch: { default: true, commit: { id: "head" } } },
    { reason: "head-changed", source: {}, branch: { default: false, commit: { id: "newer" } } },
  ])("refuses to delete the source branch when it is $reason", ({ reason, source, branch }) =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(Effect.succeed(output(sourceBranchJson(source))));
      if (branch !== undefined) {
        mockedExecute.mockReturnValueOnce(Effect.succeed(output(JSON.stringify(branch))));
      }
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const error = yield* cli
        .runMergeRequestAction({
          cwd: "/w",
          repository: "acme/web",
          number: 7,
          action: "delete-branch",
        })
        .pipe(Effect.flip);

      expect(error).toMatchObject({ _tag: "GitLabBranchDeletionRefusedError", reason });
      expect(mockedExecute).toHaveBeenCalledTimes(branch === undefined ? 1 : 2);
    }),
  );

  it.effect.each([
    { viewer: "the author who can push to the fork", username: "bilal", allowed: true },
    {
      viewer: "the author who turned them off",
      username: "bilal",
      allowCollaboration: false,
      allowed: true,
    },
    { viewer: "a target maintainer the fork lets push", username: "octocat", allowed: false },
    {
      viewer: "the author without push access",
      username: "bilal",
      pushToSourceBranch: false,
      allowed: false,
    },
    {
      viewer: "a viewer on a host that rejects the permission read",
      username: "bilal",
      rejected: true,
      allowed: false,
    },
    {
      viewer: "the author of a protected source branch",
      username: "bilal",
      sourceBranchProtected: true,
      allowed: false,
    },
    {
      viewer: "the author of a private fork",
      username: "bilal",
      sourceVisibility: "private",
      allowed: false,
    },
    {
      viewer: "the author targeting a private project",
      username: "bilal",
      targetVisibility: "private",
      allowed: false,
    },
  ])("reads a fork's maintainer edits and lets $viewer change them", (row) =>
    Effect.gen(function* () {
      const allowCollaboration = row.allowCollaboration ?? true;
      mockedExecute.mockImplementation(({ args }) =>
        Effect.succeed(
          output(
            args[1] === "graphql"
              ? JSON.stringify(
                  row.rejected === true
                    ? { errors: [{ message: "Field 'pushToSourceBranch' doesn't exist" }] }
                    : {
                        data: {
                          currentUser: { username: row.username },
                          project: {
                            visibility: row.targetVisibility ?? "public",
                            mergeRequest: {
                              author: { username: "bilal" },
                              userPermissions: {
                                pushToSourceBranch: row.pushToSourceBranch ?? true,
                              },
                              sourceBranchProtected: row.sourceBranchProtected ?? false,
                              sourceProject: { visibility: row.sourceVisibility ?? "public" },
                            },
                          },
                        },
                      },
                )
              : mergeRequestJson({
                  author,
                  source_project_id: 40,
                  target_project_id: 12,
                  allow_collaboration: allowCollaboration,
                }),
          ),
        ),
      );
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const detail = yield* cli.getMergeRequestDetail({
        cwd: "/w",
        repository: "acme/web",
        number: 7,
        downstreamChecks: false,
      });

      expect(detail.maintainerCanModify).toBe(allowCollaboration);
      expect(detail.viewerCanEditMaintainerEdits).toBe(row.allowed);
    }),
  );

  it.effect("reads who has access to the project and who is already on the merge request", () =>
    Effect.gen(function* () {
      mockedExecute
        .mockReturnValueOnce(Effect.succeed(output(mergeRequestJson({ reviewers: [reviewer] }))))
        .mockReturnValueOnce(
          Effect.succeed(output(JSON.stringify([author, reviewer, { id: 9, username: "hubot" }]))),
        );
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const list = yield* cli.listReviewerCandidates({
        cwd: "/w",
        repository: "acme/web",
        number: 7,
      });

      expect(argsOfCall(1)[1]).toBe("projects/acme%2Fweb/users?per_page=100");
      expect(list.candidates.map((candidate) => [candidate.id, candidate.isRequested])).toEqual([
        ["5", true],
        ["9", false],
      ]);
      assert.isFalse(list.truncated);
    }),
  );

  it.effect("asks GitLab to search the project's users when the menu has a query", () =>
    Effect.gen(function* () {
      mockedExecute
        .mockReturnValueOnce(
          Effect.succeed(
            output(mergeRequestJson({ reviewers: [reviewer, { id: 42, username: "unrelated" }] })),
          ),
        )
        .mockReturnValueOnce(Effect.succeed(output(JSON.stringify([reviewer]))));
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const list = yield* cli.listReviewerCandidates({
        cwd: "/w",
        repository: "acme/web",
        number: 7,
        query: "octo cat",
      });

      expect(list.candidates.map((candidate) => [candidate.login, candidate.isRequested])).toEqual([
        [reviewer.username, true],
      ]);
      expect(argsOfCall(1)[1]).toBe("projects/acme%2Fweb/users?per_page=100&search=octo%20cat");
    }),
  );

  it.effect("writes the reviewer set back with the one being asked added to it", () =>
    Effect.gen(function* () {
      mockedExecute
        .mockReturnValueOnce(Effect.succeed(output(mergeRequestJson({ reviewers: [reviewer] }))))
        .mockReturnValueOnce(Effect.succeed(output("{}")));
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      yield* cli.setReviewerRequest({
        cwd: "/w",
        repository: "acme/web",
        number: 7,
        reviewers: [{ id: "9" }],
        requested: true,
      });

      expect(argsOfCall(1)).toContain("PUT");
      expect(JSON.parse(callAt(1).stdin ?? "")).toEqual({ reviewer_ids: [5, 9] });
    }),
  );

  it.effect("takes a reviewer out of the set rather than clearing it", () =>
    Effect.gen(function* () {
      mockedExecute
        .mockReturnValueOnce(
          Effect.succeed(
            output(mergeRequestJson({ reviewers: [reviewer, { id: 9, username: "hubot" }] })),
          ),
        )
        .mockReturnValueOnce(Effect.succeed(output("{}")));
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      yield* cli.setReviewerRequest({
        cwd: "/w",
        repository: "acme/web",
        number: 7,
        reviewers: [{ id: "9" }],
        requested: false,
      });

      expect(JSON.parse(callAt(1).stdin ?? "")).toEqual({ reviewer_ids: [5] });
    }),
  );
  it.effect("reads blob ids for the marked paths at the merge request's head", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(
          output(
            JSON.stringify({
              iid: 7,
              title: "t",
              web_url: "https://gitlab.com/acme/web/-/merge_requests/7",
              source_branch: "feat",
              target_branch: "main",
              created_at: "2026-07-01T00:00:00Z",
              updated_at: "2026-07-01T00:00:00Z",
              diff_refs: { base_sha: "base", head_sha: "head", start_sha: "start" },
            }),
          ),
        ),
      );
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(
          output(
            JSON.stringify({
              data: {
                project: { repository: { blobs: { nodes: [{ path: "src/a.ts", oid: "aaa" }] } } },
              },
            }),
          ),
        ),
      );
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const revisions = yield* cli.getFileRevisions({
        cwd: "/w",
        repository: "acme/web",
        number: 7,
        paths: ["src/a.ts", "src/gone.ts"],
      });

      expect([...revisions]).toEqual([
        ["src/a.ts", "aaa"],
        ["src/gone.ts", ""],
      ]);
      const body: unknown = JSON.parse(callAt(1).stdin ?? "{}");
      expect(body).toMatchObject({
        variables: { fullPath: "acme/web", ref: "head", paths: ["src/a.ts", "src/gone.ts"] },
      });
    }),
  );

  it.effect(
    "reads line counts a hundred at a time per project, keeping the reads that answered",
    () =>
      Effect.gen(function* () {
        const variablesOf = (stdin: string | undefined) =>
          (
            JSON.parse(stdin ?? "{}") as {
              readonly variables: {
                readonly fullPath: string;
                readonly iids: ReadonlyArray<string>;
              };
            }
          ).variables;
        mockedExecute.mockImplementation((request) => {
          const { fullPath, iids } = variablesOf(request.stdin);
          // GitLab answers only what it has (iid 3 is missing), and one project's read fails.
          const nodes = iids
            .filter((iid) => iid !== "3")
            .map((iid) => ({ iid, diffStatsSummary: { additions: Number(iid), deletions: 1 } }));
          return Effect.succeed(
            output(
              JSON.stringify(
                fullPath === "acme/api"
                  ? { errors: [{ message: "Query timed out" }] }
                  : { data: { project: { mergeRequests: { nodes } } } },
              ),
            ),
          );
        });
        const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

        const stats = yield* cli.listMergeRequestStats({
          cwd: "/w",
          changeRequests: [
            ...Array.from({ length: 150 }, (_, index) => ({
              repository: "acme/web",
              number: index + 1,
            })),
            { repository: "acme/api", number: 9 },
          ],
        });

        expect(stats).toHaveLength(149);
        expect(stats).toContainEqual({
          repository: "acme/web",
          number: 150,
          additions: 150,
          deletions: 1,
        });
        expect(stats.some((stat) => stat.number === 3 || stat.repository === "acme/api")).toBe(
          false,
        );
        expect(
          mockedExecute.mock.calls.map(([request]) => {
            const { fullPath, iids } = variablesOf(request.stdin);
            return [fullPath, iids.length];
          }),
        ).toEqual([
          ["acme/web", 100],
          ["acme/web", 50],
          ["acme/api", 1],
        ]);
      }),
  );

  describe("the head pipeline's stages", () => {
    const pipeline = {
      id: 9,
      project_id: 12,
      status: "failed",
      web_url: "https://gitlab.com/acme/web/-/pipelines/9",
      source: "merge_request_event",
    };
    const stages = JSON.stringify({
      data: {
        project: {
          mergeRequest: {
            headPipeline: {
              path: "/acme/web/-/pipelines/9",
              stages: {
                nodes: [
                  { name: "build", status: "success", detailedStatus: { label: "passed" } },
                  {
                    name: "test",
                    status: "failed",
                    jobs: {
                      nodes: [{ name: "unit", status: "FAILED", webPath: "/acme/web/-/jobs/3" }],
                    },
                  },
                  {
                    name: "deploy",
                    status: "success",
                    jobs: {
                      nodes: [
                        // A trigger job without `strategy: depend` succeeds whatever its child does.
                        {
                          name: "child-pipeline",
                          status: "SUCCESS",
                          webPath: null,
                          downstreamPipeline: {
                            status: "FAILED",
                            path: "/acme/child/-/pipelines/10",
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      },
    });

    function answer(graphql: Effect.Effect<ReturnType<typeof output>, GitLabCli.GitLabCliError>) {
      mockedExecute.mockImplementation((request) =>
        request.args[1] === "graphql"
          ? request.stdin?.includes("adminMergeRequest")
            ? Effect.succeed(labelPermission)
            : graphql
          : request.args[1]?.includes("/bridges")
            ? Effect.succeed(
                output(
                  JSON.stringify([
                    {
                      name: "child-pipeline",
                      status: "success",
                      downstream_pipeline: {
                        status: "failed",
                        web_url: "https://gitlab.com/acme/child/-/pipelines/10",
                      },
                    },
                  ]),
                ),
              )
            : Effect.succeed(output(mergeRequestJson({ head_pipeline: pipeline }))),
      );
    }

    const read = (downstreamChecks: boolean) =>
      GitLabPullRequestCli.GitLabPullRequestCli.pipe(
        Effect.flatMap((cli) =>
          cli.getMergeRequestDetail({
            cwd: "/w",
            repository: "group/acme/web",
            number: 7,
            downstreamChecks,
          }),
        ),
      );

    it.effect("shows the stage jobs, and a stage GitLab listed no jobs for", () =>
      Effect.gen(function* () {
        answer(Effect.succeed(output(stages)));

        const detail = yield* read(true);

        const graphql = mockedExecute.mock.calls.find(([call]) => call.stdin?.includes("stages"));
        assert.isDefined(graphql);
        expect(JSON.parse(graphql[0].stdin ?? "").variables).toEqual({
          fullPath: "group/acme/web",
          iid: "7",
        });
        expect(detail.checks).toEqual([
          {
            name: "build",
            status: "success",
            description: "passed",
            url: "https://gitlab.com/acme/web/-/pipelines/9",
          },
          {
            name: "test / unit",
            status: "failure",
            description: null,
            url: "https://gitlab.com/acme/web/-/jobs/3",
          },
          {
            name: "deploy / child-pipeline",
            status: "failure",
            description: "Downstream pipeline",
            url: "https://gitlab.com/acme/child/-/pipelines/10",
          },
        ]);
      }),
    );

    it.effect("keeps the pipeline check where the stages cannot be read", () =>
      Effect.gen(function* () {
        answer(
          Effect.fail(
            new GitLabCli.GitLabCliCommandError({
              operation: "execute",
              command: "glab",
              cwd: "/w",
              cause: new Error("graphql unavailable"),
            }),
          ),
        );

        const detail = yield* read(true);

        expect(detail.checks).toEqual([
          {
            name: "Pipeline",
            status: "failure",
            description: "merge_request_event",
            url: "https://gitlab.com/acme/web/-/pipelines/9",
          },
          {
            name: "child-pipeline",
            status: "failure",
            description: "Downstream pipeline",
            url: "https://gitlab.com/acme/child/-/pipelines/10",
          },
        ]);
      }),
    );
  });

  it.effect("reads a merge request on a GitLab installed below a URL prefix", () =>
    Effect.gen(function* () {
      const host = "code.example.com";
      const webUrl = `https://${host}/gitlab/team/subgroup/project`;
      // As glab 1.124.0 answers for a host with `subfolder: gitlab`.
      mockedExecute.mockImplementation((request) => {
        const { args } = request;
        const command = args.join(" ");
        if (command.startsWith("auth status")) {
          return Effect.succeed(
            output(
              `${host}\n  \u2713 Logged in to ${host} as root\n  \u2713 REST API Endpoint: https://${host}/gitlab/api/v4/\n  \u2713 Subfolder: gitlab\n`,
            ),
          );
        }
        if (command.startsWith("config get subfolder")) return Effect.succeed(output("gitlab\n"));
        if (command.startsWith("repo view")) {
          return Effect.succeed(
            output(
              JSON.stringify({ path_with_namespace: "team/subgroup/project", web_url: webUrl }),
            ),
          );
        }
        if (args.includes("graphql")) {
          return Effect.succeed(output(JSON.stringify({ data: { project: null } })));
        }
        if (command.includes("projects/team%2Fsubgroup%2Fproject/merge_requests/9")) {
          return Effect.succeed(
            output(mergeRequestJson({ iid: 9, web_url: `${webUrl}/-/merge_requests/9` })),
          );
        }
        return Effect.fail(
          new GitLabCli.GitLabCliCommandError({
            operation: "execute",
            command: "glab",
            cwd: request.cwd,
            cause: new VcsProcessExitError({
              operation: "GitLabCli.execute",
              command: "glab",
              cwd: request.cwd,
              exitCode: 1,
              detail: "404 Project Not Found",
            }),
          }),
        );
      });
      const link = definition.parseChangeRequestUrl(new URL(`${webUrl}/-/merge_requests/9`));
      assert.isNotNull(link);
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
      const detail = yield* cli.getMergeRequestDetail({
        cwd: "/w",
        host: link.host,
        repository: link.repository,
        number: link.number,
      });
      expect(detail).toMatchObject({ number: 9, url: `${webUrl}/-/merge_requests/9` });
    }),
  );

  // `subfolder: gitlab`. Both `team/project`, with !9 open, and `gitlab/team/project`, with !9
  // merged, answer, so a request shows which of the two it reached.
  const prefixedHost = (host: string, prefixIsNamespace: boolean) => {
    const sent: Array<string> = [];
    const notFound = (cwd: string) =>
      Effect.fail(
        new GitLabCli.GitLabCliCommandError({
          operation: "execute",
          command: "glab",
          cwd,
          cause: new VcsProcessExitError({
            operation: "GitLabCli.execute",
            command: "glab",
            cwd,
            exitCode: 1,
            detail: "Merge request not found.",
            failureKind: "not-found",
          }),
        }),
      );
    const fingerprint = (diffHeadSha: string, state: string) =>
      JSON.stringify({
        data: {
          project: {
            mergeRequest: {
              state,
              mergeStatusEnum: "CAN_BE_MERGED",
              detailedMergeStatus: "MERGEABLE",
              conflicts: false,
              diffHeadSha,
              userPermissions: { updateMergeRequest: true },
              headPipeline: null,
              userNotesCount: 0,
              notes: { nodes: [] },
            },
          },
        },
      });
    mockedExecute.mockImplementation((request) => {
      const command = request.args.join(" ");
      if (request.args.includes("graphql")) {
        const { fullPath } = JSON.parse(request.stdin ?? "{}").variables;
        sent.push(`graphql ${fullPath}`);
        return Effect.succeed(
          output(
            fullPath === "Team/Project"
              ? fingerprint("open-head", "opened")
              : fingerprint("merged-head", "merged"),
          ),
        );
      }
      sent.push(command);
      if (command === `config get subfolder --host ${host}`) {
        return Effect.succeed(output("gitlab\n"));
      }
      if (command.startsWith("config get")) return Effect.succeed(output("\n"));
      if (command === "api namespaces/gitlab/exists") {
        return Effect.succeed(output(JSON.stringify({ exists: prefixIsNamespace })));
      }
      if (command === `repo view https://${host}/gitlab/team/project --output json`) {
        return Effect.succeed(
          output(
            JSON.stringify({
              path_with_namespace: "Team/Project",
              web_url: `https://${host}/gitlab/Team/Project`,
            }),
          ),
        );
      }
      if (command.startsWith("api projects/Team%2FProject/merge_requests/9")) {
        return Effect.succeed(output(mergeRequestJson({ iid: 9, state: "opened" })));
      }
      if (command.startsWith("mr close 9")) return Effect.succeed(output(""));
      if (command.startsWith("api projects/gitlab%2Fteam%2Fproject/merge_requests/9/commits")) {
        return Effect.succeed(output("[]"));
      }
      return notFound(request.cwd);
    });
    return sent;
  };

  it.effect("reads a link's project below a prefix no namespace is named like", () =>
    Effect.gen(function* () {
      const host = "linked.example.com";
      const sent = prefixedHost(host, false);
      const link = definition.parseChangeRequestUrl(
        new URL(`https://${host}/gitlab/team/project/-/merge_requests/9`),
      );
      assert.isNotNull(link);
      const target = { cwd: "/w", host, repository: link.repository, number: 9 };
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      const fingerprint = yield* cli.getMergeRequestWatchFingerprint(target);
      const detail = yield* cli.getMergeRequestDetail({ ...target, downstreamChecks: false });
      yield* cli.runMergeRequestAction({ ...target, action: "close" });

      expect(fingerprint?.status).toContain("opened");
      expect(detail.state).toBe("open");
      // glab is asked once which project the link names; nothing goes to the path as written after.
      expect(sent.slice(5).filter((command) => command.includes("gitlab"))).toEqual([]);
      expect(sent.filter((command) => command.startsWith("repo view"))).toHaveLength(1);
      expect(sent.at(-1)).toBe("mr close 9 --repo Team/Project");
    }),
  );

  it.effect("keeps a path as written where a namespace is named like the prefix", () =>
    Effect.gen(function* () {
      const host = "shared.example.com";
      const sent = prefixedHost(host, true);
      // Named outright from a checkout of another project, with no link to say what was meant.
      const target = { cwd: "/other", host, repository: "gitlab/team/project", number: 9 };
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      yield* cli.runMergeRequestAction({ ...target, action: "close" });
      const fingerprint = yield* cli.getMergeRequestWatchFingerprint(target);
      const missing = yield* cli.getMergeRequestDetail({ ...target, number: 10 }).pipe(Effect.flip);

      expect(sent).toContain("mr close 9 --repo gitlab/team/project");
      expect(fingerprint?.status).toContain("merged-head");
      expect(missing._tag).toBe("GitLabCliCommandError");
      expect(sent.filter((command) => /Team|repo view/u.test(command))).toEqual([]);
    }),
  );

  it.effect("waits for glab's config only on a host's first read, beside that read", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      mockedExecute.mockImplementation((request) => {
        sent.push(request.args.join(" "));
        return Effect.succeed(output(request.args[0] === "config" ? "\n" : "[]"));
      });
      const target = { cwd: "/w", host: "plain.example.com", repository: "a/b/c", number: 9 };
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;

      yield* cli.listCommits(target);
      yield* cli.listCommits(target);

      const read = expect.stringContaining("api projects/a%2Fb%2Fc/merge_requests/9/commits");
      expect(sent).toEqual([
        read,
        "config get subfolder --host plain.example.com",
        "config get api_host --host plain.example.com",
        read,
      ]);
    }),
  );
});

it("asks for a numeric reference's iid besides the recent issues and merge requests", () => {
  const recent = [
    ["order_by", "updated_at"],
    ["sort", "desc"],
  ];
  expect(GitLabPullRequestCli.referenceSearches("12")).toEqual([
    { kind: "issue", params: [["iids[]", "12"]] },
    { kind: "change-request", params: [["iids[]", "12"]] },
    { kind: "issue", params: recent },
    { kind: "change-request", params: recent },
  ]);
  expect(GitLabPullRequestCli.referenceSearches("crash")).toEqual([
    { kind: "issue", params: [...recent, ["search", "crash"], ["in", "title"]] },
    { kind: "change-request", params: [...recent, ["search", "crash"], ["in", "title"]] },
  ]);
  expect(GitLabPullRequestCli.referenceSearches("cr")).toEqual([
    { kind: "issue", params: recent },
    { kind: "change-request", params: recent },
  ]);
  expect(GitLabPullRequestCli.referenceSearches("12", "!")).toEqual([
    { kind: "change-request", params: [["iids[]", "12"]] },
    { kind: "change-request", params: recent },
  ]);
  expect(GitLabPullRequestCli.referenceSearches(undefined, "#")).toEqual([
    { kind: "issue", params: recent },
  ]);
});
