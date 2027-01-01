// oxlint-disable effecttsgo/node-builtin-import -- writes template files into a real temp git checkout synchronously
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { GitCommandError } from "@t3tools/contracts/git";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";

import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabSourceControlProvider from "./GitLabSourceControlProvider.ts";

// Real `glab mr list --output json` marshals client-go's BasicMergeRequest: a fork MR names its
// source project only by `source_project_id`, never by a `source_project` path.
it.effect("names a fork merge request's source project from real glab list output", () =>
  Effect.gen(function* () {
    const branch = "feature/fork-work\u00a0";
    const mergeRequest = (iid: number, sourceProjectId: number) => ({
      id: 9000 + iid,
      iid,
      project_id: 100,
      title: `Work ${iid}`,
      state: "opened",
      target_branch: "main",
      source_branch: branch,
      source_project_id: sourceProjectId,
      target_project_id: 100,
      draft: false,
      sha: "0123456789abcdef0123456789abcdef01234567",
      updated_at: "2026-04-07T15:00:00.000Z",
      references: { short: `!${iid}`, relative: `!${iid}`, full: `group/upstream!${iid}` },
      web_url: `https://gitlab.com/group/upstream/-/merge_requests/${iid}`,
    });
    const output = JSON.stringify([
      mergeRequest(1, 101),
      mergeRequest(2, 101),
      mergeRequest(3, 100),
      mergeRequest(4, 102),
    ]);
    const apiCalls: ReadonlyArray<string>[] = [];
    const provider = yield* GitLabSourceControlProvider.make.pipe(
      Effect.provide(
        GitLabCli.layer.pipe(
          Layer.provideMerge(
            TestSourceControlHost.layer({
              process: {
                run: (input) =>
                  Effect.sync(() => {
                    if (input.args[0] !== "api") {
                      expect(input.args).toContain(branch);
                      return TestSourceControlHost.processOutput(output);
                    }
                    apiCalls.push(input.args);
                    return TestSourceControlHost.processOutput(
                      input.args[1] === "projects/101"
                        ? JSON.stringify({ id: 101, path_with_namespace: "alice/upstream" })
                        : "not json",
                    );
                  }),
              },
            }),
          ),
          Layer.provide(FileSystem.layerNoop({})),
        ),
      ),
    );

    const upstreamHead = yield* provider.listChangeRequests({
      cwd: "/repo",
      headSelector: branch,
      state: "open",
      limit: 20,
    });
    expect(upstreamHead[0]).not.toHaveProperty("headRepositoryNameWithOwner");
    expect(apiCalls).toEqual([]);

    const changeRequests = yield* provider.listChangeRequests({
      cwd: "/repo",
      headSelector: `alice:${branch}`,
      state: "open",
      limit: 20,
    });
    // GitManager drops a cross-repository MR whose head project is unnamed.
    expect(changeRequests).toMatchObject([
      {
        number: 1,
        isCrossRepository: true,
        headRepositoryNameWithOwner: "alice/upstream",
        headRepositoryOwnerLogin: "alice",
      },
      { number: 2, isCrossRepository: true, headRepositoryNameWithOwner: "alice/upstream" },
      { number: 3, isCrossRepository: false },
      { number: 4, isCrossRepository: true },
    ]);
    expect(changeRequests[2]).not.toHaveProperty("headRepositoryNameWithOwner");
    expect(changeRequests[3]).not.toHaveProperty("headRepositoryNameWithOwner");
    expect(apiCalls).toHaveLength(2);
    expect(apiCalls).toEqual(
      expect.arrayContaining([
        ["api", "projects/101"],
        ["api", "projects/102"],
      ]),
    );
  }),
);

it.effect("checks glab's target only when an override or another remote can change it", () =>
  withRepository(({ cwd, git }) =>
    Effect.gen(function* () {
      const remoteUrl = "git@gitlab.com:you/repo.git";
      const environment: NodeJS.ProcessEnv = {};
      yield* git("remote", "add", "origin", remoteUrl);
      const reads: string[] = [];
      const provider = yield* GitLabSourceControlProvider.make.pipe(
        Effect.provide(
          Layer.mock(GitLabCli.GitLabCli)({
            execute: ({ args }) =>
              Effect.sync(() => {
                const path = args[1]!;
                reads.push(path);
                const upstream = path === "projects/:fullpath";
                return TestSourceControlHost.processOutput(
                  JSON.stringify({
                    id: upstream ? 100 : 101,
                    path_with_namespace: upstream ? "group/repo" : "you/repo",
                  }),
                );
              }),
          }),
        ),
        Effect.provideService(HostProcess.Environment, environment),
      );
      const targetsOrigin = () =>
        provider.createsChangeRequestsIn!({
          cwd,
          context: {
            provider: {
              kind: SourceControlProviderKind.make("gitlab"),
              name: "GitLab",
              baseUrl: "https://gitlab.com",
            },
            remoteName: "origin",
            remoteUrl,
          },
          repository: "you/repo",
        });
      expect(yield* targetsOrigin()).toBe(true);
      expect(reads).toEqual([]);
      environment.GITLAB_REPO = "group/repo";
      expect(yield* targetsOrigin()).toBe(false);
      expect(reads).toEqual(["projects/:fullpath", "projects/you%2Frepo"]);
      delete environment.GITLAB_REPO;
      for (const [key, value] of [
        ["remote.origin.glab-resolved-base", "base:group/repo"],
        ["remote.origin.glab-resolved", "group/repo"],
      ] as const) {
        yield* git("config", key, value);
        expect(yield* targetsOrigin()).toBe(false);
        yield* git("config", "--unset", key);
      }
      yield* git("config", "remote.origin.glab-resolved-base", "base");
      expect(yield* targetsOrigin()).toBe(true);
      // glab prefers upstream over origin, so adding it must take effect immediately.
      yield* git("remote", "add", "upstream", "git@gitlab.com:group/repo.git");
      expect(yield* targetsOrigin()).toBe(false);
      expect(reads).toHaveLength(8);
    }),
  ),
);

const withRepository = <A, E>(
  test: (input: {
    readonly cwd: string;
    readonly git: (...args: string[]) => Effect.Effect<string, GitCommandError>;
    readonly write: (path: string, contents: string) => Effect.Effect<void>;
    readonly readTemplate: (treeish?: string) => Effect.Effect<Option.Option<string>>;
  }) => Effect.Effect<A, E, SourceControlHost.SourceControlHost>,
) =>
  Effect.gen(function* () {
    const host = yield* SourceControlHost.SourceControlHost;
    const cwd = yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-gitlab-template-"))),
      (directory) => Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
    );
    const git = (...args: string[]) =>
      host.git
        .execute({ operation: "GitLabTemplate.test", cwd, args })
        .pipe(Effect.map((result) => result.stdout.trim()));
    const write = (path: string, contents: string) =>
      Effect.sync(() => {
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(cwd, path)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(cwd, path), contents);
      });
    yield* git("init", "--initial-branch=main");
    yield* git("config", "user.email", "test@example.com");
    yield* git("config", "user.name", "Test User");
    yield* write("README.md", "hello\n");
    yield* git("add", "README.md");
    yield* git("commit", "-m", "Initial commit");
    const provider = yield* GitLabSourceControlProvider.make.pipe(
      Effect.provide(Layer.mock(GitLabCli.GitLabCli)({})),
    );
    return yield* test({
      cwd,
      git,
      write,
      readTemplate: (treeish = "HEAD") => provider.readChangeRequestTemplate!({ cwd, treeish }),
    });
  }).pipe(Effect.scoped, Effect.provide(TestSourceControlHost.layerWithRealGit()));

const DEFAULT_TEMPLATE = ".gitlab/merge_request_templates/Default.md";

it.effect("bounds GitLab template content and marks truncation", () =>
  withRepository(({ git, write, readTemplate }) =>
    Effect.gen(function* () {
      const prefix = "a".repeat(8_000);
      yield* write(DEFAULT_TEMPLATE, prefix + "EXCLUDED_SUFFIX");
      yield* git("add", ".gitlab");
      yield* git("commit", "-m", "Add a large template");

      expect(yield* readTemplate()).toEqual(Option.some(prefix + "\n\n[truncated]"));
    }),
  ),
);
