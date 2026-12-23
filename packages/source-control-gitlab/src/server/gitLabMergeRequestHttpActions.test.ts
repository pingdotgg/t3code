import { describe, expect, it, vi } from "@effect/vitest";
import { ChildProcessSpawner } from "effect/process";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabCredentials from "./GitLabCredentials.ts";
import * as GitLabPullRequestCli from "./GitLabPullRequestCli.ts";
import * as GitLabPullRequestProvider from "./GitLabPullRequestProvider.ts";

function apiOutput(body: unknown) {
  return {
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout: JSON.stringify(body),
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutInvalidUtf8: false,
  };
}

function makeLayer(tokens: Record<string, string>) {
  const mockedExecute = vi.fn<GitLabCli.GitLabCli["Service"]["execute"]>();
  const credsLayer = GitLabCredentials.layer.pipe(
    Layer.provide(
      TestSourceControlHost.layer({
        settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
          sourceControlHosts: { gitlab: { tokens } },
        }),
      }),
    ),
  );
  const cliLayer = GitLabPullRequestCli.layer.pipe(
    Layer.provide(
      Layer.mergeAll(Layer.mock(GitLabCli.GitLabCli)({ execute: mockedExecute }), credsLayer),
    ),
  );
  return { mockedExecute, cliLayer };
}

const sampleMr = {
  iid: 7,
  title: "Draft: Improve sync",
  web_url: "https://gitlab.com/acme/web/-/merge_requests/7",
  source_branch: "feat/sync",
  target_branch: "main",
  state: "opened",
  created_at: "2026-07-01T00:00:00Z",
  updated_at: "2026-07-02T00:00:00Z",
  author: { id: 1, username: "alice" },
  diff_refs: {
    base_sha: "base-sha",
    head_sha: "head-sha-1",
    start_sha: "start-sha",
  },
  squash: false,
  squash_on_merge: false,
  rebase_in_progress: false,
};

describe("GitLabPullRequestCli HTTP merge request actions", () => {
  it.effect(
    "routes close, reopen, draft, ready, update-branch, merge, and enable-auto-merge over HTTP api",
    () =>
      Effect.gen(function* () {
        const { mockedExecute, cliLayer } = makeLayer({ "gitlab.com": "glpat-test-token" });
        let currentTitle = "Add sync";
        mockedExecute.mockImplementation((req) => {
          const path = req.args[1] ?? "";
          const method = req.args.includes("--method")
            ? req.args[req.args.indexOf("--method") + 1]
            : "GET";
          if (method === "GET" && path === "projects/acme%2Fweb/merge_requests/7") {
            return Effect.succeed(apiOutput({ ...sampleMr, title: currentTitle }));
          }
          if (method === "PUT" && path === "projects/acme%2Fweb/merge_requests/7") {
            const parsed = JSON.parse(req.stdin ?? "{}") as {
              title?: string;
              state_event?: string;
            };
            if (parsed.title) currentTitle = parsed.title;
            return Effect.succeed(apiOutput({ ...sampleMr, title: currentTitle }));
          }
          if (method === "PUT" && path === "projects/acme%2Fweb/merge_requests/7/rebase") {
            return Effect.succeed(apiOutput({ rebase_in_progress: true }));
          }
          if (method === "PUT" && path === "projects/acme%2Fweb/merge_requests/7/merge") {
            return Effect.succeed(apiOutput({ ...sampleMr, state: "merged" }));
          }
          return Effect.succeed(apiOutput({}));
        });

        yield* Effect.gen(function* () {
          const prCli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
          const base = { cwd: "/repo", repository: "acme/web", number: 7 };

          yield* prCli.runMergeRequestAction({ ...base, action: "close" });
          yield* prCli.runMergeRequestAction({ ...base, action: "reopen" });
          yield* prCli.runMergeRequestAction({ ...base, action: "draft" });
          yield* prCli.runMergeRequestAction({ ...base, action: "ready" });
          yield* prCli.runMergeRequestAction({ ...base, action: "update-branch" });
          yield* prCli.runMergeRequestAction({
            ...base,
            action: "merge",
            mergeMethod: "squash",
            expectedHeadSha: "head-sha-1",
          });
          yield* prCli.runMergeRequestAction({
            ...base,
            action: "enable-auto-merge",
            mergeMethod: "merge",
          });
        }).pipe(Effect.provide(cliLayer));

        expect(mockedExecute.mock.calls.every(([call]) => call.args[0] === "api")).toBe(true);

        const writes = mockedExecute.mock.calls
          .filter(([call]) => call.args.includes("PUT"))
          .map(([call]) => ({
            path: call.args[1],
            body: call.stdin ? JSON.parse(call.stdin) : undefined,
          }));

        expect(writes).toEqual([
          { path: "projects/acme%2Fweb/merge_requests/7", body: { state_event: "close" } },
          { path: "projects/acme%2Fweb/merge_requests/7", body: { state_event: "reopen" } },
          { path: "projects/acme%2Fweb/merge_requests/7", body: { title: "Draft: Add sync" } },
          { path: "projects/acme%2Fweb/merge_requests/7", body: { title: "Add sync" } },
          { path: "projects/acme%2Fweb/merge_requests/7/rebase", body: undefined },
          {
            path: "projects/acme%2Fweb/merge_requests/7/merge",
            body: { sha: "head-sha-1", squash: true },
          },
          {
            path: "projects/acme%2Fweb/merge_requests/7/merge",
            body: { sha: "head-sha-1", merge_when_pipeline_succeeds: true },
          },
        ]);
      }),
  );

  it.effect.each([
    { transport: "a token", tokens: { "gitlab.com": "glpat-test-token" } },
    { transport: "glab", tokens: {} },
  ])("a merge through $transport joins the project's merge train", ({ tokens }) =>
    Effect.gen(function* () {
      const { mockedExecute, cliLayer } = makeLayer(tokens);
      const merges: Array<unknown> = [];
      mockedExecute.mockImplementation(({ args, stdin }) => {
        const [command, target = ""] = args;
        if (command === "mr") {
          merges.push(args.includes("--auto-merge=true"));
          return Effect.succeed(apiOutput({}));
        }
        if (target.startsWith("projects/acme%2Fweb?")) {
          return Effect.succeed(apiOutput({ merge_method: "merge", merge_trains_enabled: true }));
        }
        if (target.includes("/merge_trains/main?")) {
          return Effect.succeed(
            apiOutput([
              { merge_request: { iid: 3 }, status: "fresh", pipeline: { status: "running" } },
              { merge_request: { iid: 7 }, status: "idle" },
            ]),
          );
        }
        if (args.includes("PUT")) {
          merges.push(JSON.parse(stdin ?? "{}").merge_when_pipeline_succeeds);
        }
        return Effect.succeed(apiOutput({ ...sampleMr, merge_when_pipeline_succeeds: true }));
      });

      const summary = yield* Effect.gen(function* () {
        const provider = yield* GitLabPullRequestProvider.make;
        return yield* provider.runAction({
          cwd: "/repo",
          host: "gitlab.com",
          repository: "acme/web",
          number: 7,
          action: "merge",
        });
      }).pipe(Effect.provide(cliLayer));

      expect(merges).toEqual([true]);
      expect(summary).toMatchObject({
        state: "open",
        autoMergeEnabled: true,
        mergeQueue: { state: "queued", position: 2 },
      });
    }),
  );

  it.effect("falls back to glab mr CLI when no token is configured", () =>
    Effect.gen(function* () {
      const { mockedExecute, cliLayer } = makeLayer({});
      mockedExecute.mockReturnValue(Effect.succeed(apiOutput({})));

      yield* Effect.gen(function* () {
        const prCli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
        yield* prCli.runMergeRequestAction({
          cwd: "/repo",
          repository: "acme/web",
          number: 7,
          action: "close",
        });
      }).pipe(Effect.provide(cliLayer));

      expect(mockedExecute).toHaveBeenCalledWith(
        expect.objectContaining({
          args: ["mr", "close", "7", "--repo", "acme/web"],
        }),
      );
    }),
  );
});
